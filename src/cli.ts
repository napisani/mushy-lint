import { BunServices } from "@effect/platform-bun";
import { runMain, runtimeExitCode } from "./runtime.ts";
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Layer,
  Predicate,
  Runtime,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { createHash } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  createArtifacts,
  reviewLedger,
  writeArtifact,
  writeArtifacts,
  writeTerminalArtifacts,
} from "./artifacts.ts";
import { classifyPlan } from "./check.ts";
import { createLiveClassification } from "./classification.ts";
import { type Config, loadConfig, Parallelism, parseConfig } from "./config.ts";
import { processEnvironment } from "./credentials.ts";
import { eligibleFiles, rankFiles } from "./files.ts";
import { changedLinesSince, DiffRef, gitProvenance, listFiles } from "./git.ts";
import type { Sampling } from "./model.ts";
import { createSourceParser, GrammarError } from "./parser.ts";
import { planInWorker, planWorkerLayer } from "./plan-worker.ts";
import {
  formatPlanText,
  formatResult,
  type OutputFormat,
  ruleCoverage,
} from "./report.ts";
import { readTextFile } from "./text.ts";

const USAGE = `Usage: mushy-lint <check|files|grammar> [paths...] [options]

Commands:
  check                   Plan source evidence and optionally classify it
  files                   List files admitted by Git, config, paths, and diff
  grammar                 List installed TS/TSX node and field names

Options:
  -c, --config <path>      Config file (default: mushy-lint.yaml)
  -d, --diff <ref>         Only evaluate targets whose captured evidence changed
  -f, --format <fmt>       text | json (default: text)
  -j, --concurrency <n>    Parallel classification requests (default: config value)
      --dry-run           Inspect evidence without inference or credentials
      --sample <n>        Select at most n eligible files, without a size cutoff
      --seed <text>       Reproduce a sample (otherwise generate and record a seed)
      --stratify          Prefer files covering different rules (check only)
      --credential-file <path>  Explicit dotenv file; read only apiKeyEnv
      --artifacts <path>  Write private review artifacts to a NEW directory
  -h, --help              Show this help

Exit status: 0 complete, 2 usage error or incomplete evaluation.
Scores never determine the exit status. Environment credentials take precedence.
`;

const Off = Schema.Boolean.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(false)),
);

const Options = Schema.Struct({
  config: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("mushy-lint.yaml")),
  ),
  diff: Schema.optionalKey(Schema.String),
  format: Schema.Literals(["text", "json"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("text")),
  ),
  concurrency: Schema.optionalKey(
    Schema.NumberFromString.pipe(Schema.decodeTo(Parallelism)),
  ),
  sample: Schema.optionalKey(
    Schema.NumberFromString.pipe(
      Schema.decodeTo(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    ),
  ),
  seed: Schema.optionalKey(Schema.NonEmptyString),
  stratify: Off,
  "credential-file": Schema.optionalKey(Schema.String),
  artifacts: Schema.optionalKey(Schema.String),
  "dry-run": Off,
  help: Off,
}).check(
  Schema.makeFilter(
    (options) =>
      options.sample !== undefined ||
      (options.seed === undefined && !options.stratify) ||
      "seed and stratify require sample",
  ),
);

class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

type Options = typeof Options.Type;

type ScopeInput = {
  config: Config;
  cwd: string;
  paths: string[];
  options: Options;
};

function json<T>(value: T): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const discover = Effect.fn("Source.discover")(function* (input: ScopeInput) {
  const { cwd, options } = input;

  const changed =
    options.diff === undefined
      ? null
      : yield* changedLinesSince({ ref: options.diff, cwd });

  const listed = yield* listFiles({ cwd, paths: input.paths });

  const candidates = eligibleFiles({
    config: input.config,
    files: listed,
    changed,
  });

  const seed =
    options.seed ??
    (options.sample === undefined
      ? ""
      : yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()));

  const files =
    options.sample === undefined || options.stratify
      ? candidates
      : rankFiles(candidates, seed).slice(0, options.sample).sort();

  return { changed, candidates, seed, files };
});

const preparePlan = Effect.fn("Source.prepare")(function* (input: ScopeInput) {
  const scope = yield* discover(input);

  const sampling: Sampling =
    input.options.sample === undefined
      ? { mode: "all", candidates: scope.candidates.length, files: scope.files }
      : {
          mode: input.options.stratify ? "rule-stratified" : "random",
          seed: scope.seed,
          requested: input.options.sample,
          candidates: scope.candidates.length,
          files: scope.files,
        };

  return yield* planInWorker({
    config: input.config,
    cwd: input.cwd,
    changed: scope.changed,
    sampling,
  });
});

const stdout = (content: string) =>
  Stdio.Stdio.use((stdio) => Stream.run(Stream.make(content), stdio.stdout()));

const stderr = (content: string) =>
  Stdio.Stdio.use((stdio) => Stream.run(Stream.make(content), stdio.stderr()));

const grammar = Effect.fn("Source.grammar")(function* (format: OutputFormat) {
  const parser = yield* createSourceParser();

  const variants = yield* Effect.forEach(["ts", "tsx"], (extension) =>
    Effect.gen(function* () {
      const tree = yield* parser.parse({
        file: `grammar.${extension}`,
        source: "",
      });

      if (!tree) {
        return yield* new GrammarError({
          message: "Installed grammar did not parse",
        });
      }

      const language = tree.language;

      const nodes = Array.from(
        { length: language.nodeTypeCount },
        (_, index) => ({
          name: language.nodeTypeForId(index),
          named: language.nodeTypeIsNamed(index),
        }),
      );

      const fields = Array.from({ length: language.fieldCount }, (_, index) =>
        language.fieldNameForId(index + 1),
      );

      return { extension, nodes, fields };
    }).pipe(Effect.scoped),
  );

  yield* stdout(
    format === "json"
      ? json(variants)
      : variants
          .map(
            (variant) =>
              `${variant.extension}\nNodes: ${variant.nodes
                .flatMap((node) => (node.named ? [node.name] : []))
                .join(", ")}\nFields: ${variant.fields.join(", ")}`,
          )
          .join("\n") + "\n",
  );
}, Effect.scoped);

function inputPath(cwd: string, path: string): string {
  // The filesystem must resolve symlinks and parent references in order.
  return isAbsolute(path) ? path : `${cwd}${sep}${path}`;
}

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

type CommitArtifactStatus = (code: number) => Effect.Effect<void>;

const executeCheck = Effect.fn("Cli.check")(function* (input: {
  cwd: string;
  options: Options;
  paths: string[];
  argv: readonly string[];
  commitArtifactStatus: CommitArtifactStatus;
}) {
  const { cwd, options, paths, argv } = input;
  const configPath = inputPath(cwd, options.config);
  const configText = yield* readTextFile(configPath);

  const directory =
    options.artifacts === undefined
      ? undefined
      : resolve(cwd, options.artifacts);

  if (directory !== undefined) {
    yield* createArtifacts(directory);
    yield* writeArtifact({
      directory,
      name: "config.yaml",
      content: configText,
    });
  }

  const startedAt = yield* nowIso;

  return yield* Effect.gen(function* () {
    const parsed = yield* parseConfig(configText);

    const config =
      options.concurrency === undefined
        ? parsed
        : {
            ...parsed,
            classification: {
              ...parsed.classification,
              concurrency: options.concurrency,
            },
          };

    const plan = yield* preparePlan({ cwd, config, options, paths });

    const emitPlan =
      directory !== undefined ||
      (options["dry-run"] && options.format === "json");

    const coverage = emitPlan ? ruleCoverage(plan) : [];
    const planJson = emitPlan ? json({ ...plan, coverage }) : "";

    if (directory !== undefined) {
      const git = yield* gitProvenance(cwd);
      yield* writeArtifacts(directory, {
        "run.json": json({
          cwd,
          argv,
          binary: process.execPath,
          entrypoint: Bun.main,
          startedAt,
          config: {
            path: configPath,
            sha256: createHash("sha256").update(configText).digest("hex"),
          },
          git,
          sampling: plan.sampling,
        }),
        "plan.json": planJson,
        "rules.json": json(plan.rules),
      });
    }

    if (options["dry-run"]) {
      yield* stdout(
        options.format === "json" ? planJson : formatPlanText(plan),
      );

      if (directory !== undefined) {
        yield* writeArtifact({
          directory,
          name: "coverage.json",
          content: json(coverage),
        });
      }

      return plan.issues.length > 0 || plan.results.length > 0 ? 2 : 0;
    }

    const classification = yield* createLiveClassification({
      config: config.classification,
      credentialFile:
        options["credential-file"] === undefined
          ? undefined
          : inputPath(cwd, options["credential-file"]),
    });

    const result = yield* classifyPlan({ plan, classification });
    const reportText = formatResult(result, options.format);

    if (directory !== undefined) {
      yield* writeArtifacts(directory, {
        "report.json":
          options.format === "json" ? reportText : formatResult(result, "json"),
        "review.json": json(reviewLedger(result)),
        "coverage.json": json(result.coverage),
      });
    }

    yield* stdout(reportText);

    return result.issues.length > 0 || result.summary.notEvaluated > 0 ? 2 : 0;
  }).pipe(
    Effect.map((code) => ({ code, diagnostics: "" })),
    Effect.catch((error) => {
      const diagnostics = `mushy-lint: ${error.message}\n`;

      return stderr(diagnostics).pipe(
        Effect.ignore,
        Effect.as({ code: 2, diagnostics }),
      );
    }),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        if (directory === undefined) {
          return;
        }

        const interrupted =
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

        const { code, diagnostics } = Exit.isSuccess(exit)
          ? exit.value
          : {
              code: runtimeExitCode(exit),
              diagnostics: interrupted ? "" : "mushy-lint: internal failure\n",
            };

        const completedAt = yield* nowIso;
        const completed = { startedAt, completedAt, exitCode: code };

        const outcome = interrupted
          ? { ...completed, status: "interrupted" }
          : completed;

        const commit = writeTerminalArtifacts(
          directory,
          {
            "stderr.txt": diagnostics,
            "outcome.json": json(outcome),
          },
          code,
        ).pipe(Effect.tap(() => input.commitArtifactStatus(code)));

        yield* interrupted ? commit.pipe(Effect.ignore) : commit;
      }),
    ),
    Effect.map(({ code }) => code),
  );
}, Effect.scoped);

export const runCli = Effect.fn("Cli.run")(function* (
  cwd: string,
  commitArtifactStatus: CommitArtifactStatus = () => Effect.void,
) {
  const argv = yield* Stdio.Stdio.use((stdio) => stdio.args);

  // Keep Node's tokenization contract, including interleaved flags and positionals.
  const { values, positionals } = yield* Effect.try({
    try: () =>
      parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          config: { type: "string", short: "c" },
          diff: { type: "string", short: "d" },
          format: { type: "string", short: "f" },
          concurrency: { type: "string", short: "j" },
          sample: { type: "string" },
          seed: { type: "string" },
          stratify: { type: "boolean" },
          artifacts: { type: "string" },
          "credential-file": { type: "string" },
          "dry-run": { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      }),
    catch: (cause) => {
      if (!(cause instanceof TypeError)) {
        throw cause;
      }

      return new UsageError({ message: cause.message });
    },
  });

  const options = yield* Schema.decodeUnknownEffect(Options)(values);
  const [command, ...paths] = positionals;

  if (options.help || !["check", "files", "grammar"].includes(command ?? "")) {
    yield* stdout(USAGE);

    return options.help ? 0 : 2;
  }

  if (command === "grammar") {
    if (
      paths.length > 0 ||
      Object.keys(values).some((key) => key !== "format")
    ) {
      return yield* new UsageError({
        message: "grammar accepts only --format",
      });
    }

    yield* grammar(options.format);

    return 0;
  }

  if (options.diff !== undefined) {
    yield* Schema.decodeUnknownEffect(DiffRef)(options.diff);
  }

  if (command === "files") {
    if (
      Object.keys(values).some(
        (flag) =>
          !["config", "diff", "format", "sample", "seed"].includes(flag),
      )
    ) {
      return yield* new UsageError({
        message:
          "files accepts paths, config, diff, format, sample, and seed only",
      });
    }

    const config = yield* loadConfig(inputPath(cwd, options.config));
    const scope = yield* discover({ cwd, config, options, paths });
    yield* stdout(
      options.format === "json"
        ? json({
            candidates: scope.candidates.length,
            files: scope.files,
            seed: options.sample === undefined ? null : scope.seed,
            requested: options.sample ?? null,
          })
        : `${scope.files.join("\n")}${scope.files.length > 0 ? "\n" : ""}`,
    );

    return 0;
  }

  return yield* executeCheck({
    cwd,
    options,
    paths,
    argv,
    commitArtifactStatus,
  });
});

if (import.meta.main) {
  const live = Layer.mergeAll(
    BunServices.layer,
    FetchHttpClient.layer,
    SecureRandom.layerWebCrypto,
    processEnvironment,
    planWorkerLayer,
  );

  let artifactStatus: number | undefined;

  const commitArtifactStatus: CommitArtifactStatus = (code) =>
    Effect.sync(() => {
      artifactStatus = code;
    });

  runMain(
    runCli(process.cwd(), commitArtifactStatus).pipe(
      Effect.catch((error) =>
        stderr(`mushy-lint: ${error.message}\n`).pipe(
          Effect.ignore,
          Effect.as(2),
        ),
      ),
      Effect.tapCause((cause) =>
        Cause.hasDies(cause)
          ? stderr("mushy-lint: internal failure\n").pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.provide(live),
    ),
    {
      // The runtime's default reporter writes to the JSON output channel.
      disableErrorReporting: true,
      teardown: (exit, finish) => {
        if (Exit.isSuccess(exit) && Predicate.isNumber(exit.value)) {
          return finish(exit.value);
        }

        // A signal during the terminal write must agree with the recorded exit.
        if (
          artifactStatus !== undefined &&
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause)
        ) {
          return finish(artifactStatus);
        }

        return Runtime.defaultTeardown(exit, finish);
      },
    },
  );
}
