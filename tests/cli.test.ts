import { BunWorker } from "@effect/platform-bun";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { SecureRandom } from "effect/crypto";
import { writeTerminalArtifacts } from "../src/artifacts.ts";
import { runCli } from "../src/cli.ts";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  PlatformError,
  Result,
  Schedule,
  Schema,
  Sink,
  Stdio,
} from "effect";
import { captureCommand, runCommand } from "../src/command.ts";
import { AnalysisReport, PlanWithCoverage, Sampling } from "../src/model.ts";
import {
  CONFIG,
  decodeJson,
  exists,
  readJson,
  readText,
  runTest,
  suiteDirectory,
  writeText,
} from "./helpers.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";

const directory = suiteDirectory("mushy-cli-");
let cwd: string;
const cli = join(import.meta.dir, "../src/cli.ts");

beforeAll(
  runTest(function* () {
    cwd = yield* directory.create;
    yield* runCommand({ command: "git", cwd, args: ["init", "-q"] });
    yield* writeText(
      join(cwd, "rules.yaml"),
      CONFIG.replace(
        "version: 2",
        "version: 2\nclassification:\n  provider: openrouter\n  model: typesafe/jev-1.13\n  apiKeyEnv: MUSHY_LINT_TEST_MISSING_KEY",
      ),
    );
    yield* writeText(
      join(cwd, "src/valid.ts"),
      "function load() { try { read(); } catch { throw new Error('failed'); } }",
    );
    yield* writeText(join(cwd, "src/broken.ts"), "function broken( {");
    yield* writeText(
      join(cwd, "src/plain.ts"),
      "function plain() { return 1; }",
    );
    yield* writeText(join(cwd, "src/skip/a.ts"), "function skipped() {}");
    yield* writeText(join(cwd, "src/no.js"), "function javascript() {}");
  }),
);

afterAll(
  runTest(function* () {
    yield* directory.close;
  }),
);

function run(input: { args: string[]; command?: string }) {
  return captureCommand({
    command: process.execPath,
    args: [
      "--no-env-file",
      cli,
      input.command ?? "check",
      "--config",
      "rules.yaml",
      "--format",
      "json",
      ...input.args,
    ],
    cwd,
    env: { MUSHY_LINT_TEST_MISSING_KEY: "" },
  });
}

const Listed = Schema.Struct({
  candidates: Schema.Int,
  files: Schema.Array(Schema.String),
  seed: Schema.String,
});

const Review = Schema.Array(
  Schema.Struct({
    decision: Schema.Null,
    status: Schema.Literal("not_evaluated"),
    question: Schema.String,
  }),
);

const RunMetadata = Schema.Struct({ sampling: Sampling });

const Grammars = Schema.Array(
  Schema.Struct({
    extension: Schema.String,
    nodes: Schema.Array(
      Schema.Struct({
        name: Schema.NullOr(Schema.String),
        named: Schema.Boolean,
      }),
    ),
    fields: Schema.Array(Schema.NullOr(Schema.String)),
  }),
);

describe("CLI", () => {
  test(
    "dry run needs no credentials and emits source evidence and resolved rules",
    runTest(function* () {
      const result = yield* run({
        args: [
          "--dry-run",
          "src/valid.ts",
          "--credential-file",
          "nonexistent.env",
        ],
      });

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const plan = yield* decodeJson(PlanWithCoverage)(result.stdout);
      expect(plan.evaluations).toHaveLength(2);
      expect(plan.classification.provider).toBe("openrouter");
      expect(plan.evaluations[0]?.state.code?.[0]).toContain("catch");
      expect(plan.rules[0]?.includeIf?.name).toBe("catches");
      expect(plan.coverage[0]?.eligible).toBe(1);
    }),
  );
  test(
    "incomplete parsing is explicit and exits 2",
    runTest(function* () {
      const result = yield* run({ args: ["--dry-run", "src/broken.ts"] });
      expect(result.code).toBe(2);
      expect(result.stdout).toContain('"reason": "parse_error"');
    }),
  );
  test(
    "missing credentials produce not-evaluated results rather than fabricated scores",
    runTest(function* () {
      const result = yield* run({ args: ["src/valid.ts"] });
      expect(result.code).toBe(2);
      const report = yield* decodeJson(AnalysisReport)(result.stdout);
      expect(report.results).toHaveLength(2);
      const first = report.results[0];
      expect(first?.status).toBe("not_evaluated");
      expect(first?.status === "not_evaluated" && first.message).toContain(
        "MUSHY_LINT_TEST_MISSING_KEY",
      );
      expect(report.summary.requests).toBe(0);
      expect(report.summary.inputTokens).toBeNull();
      expect(
        report.results.every(
          (row) =>
            row.status === "not_evaluated" && row.reason === "request_failed",
        ),
      ).toBe(true);
      expect(report.coverage[0]?.notEvaluated).toBe(1);
    }),
  );
  test(
    "file discovery and sampling use the same config scope as planning",
    runTest(function* () {
      const first = yield* run({
        command: "files",
        args: ["--sample", "2", "--seed", "repeat"],
      });

      const second = yield* run({
        command: "files",
        args: ["--sample", "2", "--seed", "repeat"],
      });

      expect(first).toEqual(second);
      const listed = yield* decodeJson(Listed)(first.stdout);
      expect(listed.candidates).toBe(3);
      expect(listed.files).toHaveLength(2);
      expect(
        listed.files.every(
          (file) => file.endsWith(".ts") && !file.includes("skip"),
        ),
      ).toBe(true);

      const checked = yield* run({
        args: ["--dry-run", "--sample", "2", "--seed", "repeat"],
      });

      const plan = yield* decodeJson(PlanWithCoverage)(checked.stdout);
      expect(plan.sources.map((source) => source.file)).toEqual([
        ...listed.files,
      ]);
    }),
  );
  test(
    "changed-line ranges survive the worker handoff",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const worktree = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-worker-diff-",
      });

      const file = "src/ranges.ts";
      const unchanged = "function unchanged() { return 1; }\n";
      yield* writeText(join(worktree, "rules.yaml"), CONFIG);
      yield* writeText(
        join(worktree, file),
        `${unchanged}function edited() { return 1; }\n`,
      );
      yield* runCommand({
        command: "git",
        cwd: worktree,
        args: ["init", "-q"],
      });
      yield* runCommand({
        command: "git",
        cwd: worktree,
        args: ["add", "--", file],
      });
      yield* runCommand({
        command: "git",
        cwd: worktree,
        args: [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@localhost",
          "commit",
          "-qm",
          "baseline",
        ],
      });
      yield* writeText(
        join(worktree, file),
        `${unchanged}function edited() { return 2; }\n`,
      );

      const result = yield* captureCommand({
        command: process.execPath,
        cwd: worktree,
        args: [
          "--no-env-file",
          cli,
          "check",
          "-c",
          "rules.yaml",
          "--diff",
          "HEAD",
          "--dry-run",
          "-f",
          "json",
        ],
      });

      expect(result.code).toBe(0);
      const plan = yield* decodeJson(PlanWithCoverage)(result.stdout);
      expect(plan.evaluations).toHaveLength(1);
      expect(plan.evaluations[0]?.state.code).toEqual([
        "function edited() { return 2; }",
      ]);
    }),
  );

  test(
    "rule-stratified sampling prefers eligible coverage and preserves sample counts",
    runTest(function* () {
      const result = yield* run({
        args: ["--dry-run", "--sample", "1", "--seed", "repeat", "--stratify"],
      });

      expect(result.code).toBe(0);
      const plan = yield* decodeJson(PlanWithCoverage)(result.stdout);
      expect(plan.sources.map((source) => source.file)).toEqual([
        "src/valid.ts",
      ]);
      expect(plan.sampling).toEqual({
        mode: "rule-stratified",
        candidates: 3,
        requested: 1,
        seed: "repeat",
        files: ["src/valid.ts"],
      });
      expect(plan.summary).toEqual({ files: 1, targets: 1, excluded: 0 });
      expect(plan.coverage.every((rule) => rule.eligible === 1)).toBe(true);
    }),
  );
  test(
    "private artifacts retain incomplete outcomes and every review row",
    runTest(function* () {
      const directory = join(cwd, "live-artifacts");

      const result = yield* run({
        args: [
          "src/valid.ts",
          "--artifacts",
          directory,
          "--sample",
          "1",
          "--seed",
          "audit",
        ],
      });

      expect(result.code).toBe(2);
      expect(yield* readText(join(directory, "exit-status.txt"))).toBe("2\n");
      expect(yield* readText(join(directory, "config.yaml"))).toBe(
        yield* readText(join(cwd, "rules.yaml")),
      );
      const review = yield* readJson(Review, join(directory, "review.json"));
      expect(review).toHaveLength(2);

      const metadata = yield* readJson(
        RunMetadata,
        join(directory, "run.json"),
      );

      expect(metadata.sampling).toMatchObject({
        seed: "audit",
        candidates: 1,
        files: ["src/valid.ts"],
      });

      const plan = yield* readJson(
        PlanWithCoverage,
        join(directory, "plan.json"),
      );

      expect(plan.sources).toHaveLength(1);
      expect(plan.sources[0]?.sha256).toHaveLength(64);
      expect(plan.sources[0]?.bytes).toBeGreaterThan(0);
      const fs = yield* FileSystem.FileSystem;
      expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
      expect(
        (yield* fs.stat(join(directory, "report.json"))).mode & 0o777,
      ).toBe(0o600);

      const repeated = yield* run({
        args: ["src/valid.ts", "--artifacts", directory],
      });

      expect(repeated.code).toBe(2);
      expect(repeated.stderr).toContain("EEXIST");
      expect(yield* readText(join(directory, "exit-status.txt"))).toBe("2\n");
    }),
  );
  test(
    "files and check accept BOM-marked UTF-16 configs",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = join(cwd, "utf16.yaml");
      yield* fs.writeFile(
        path,
        Buffer.concat([
          Buffer.from([255, 254]),
          Buffer.from(CONFIG, "utf16le"),
        ]),
      );

      const files = yield* run({
        command: "files",
        args: ["--config", path, "src/valid.ts"],
      });

      const checked = yield* run({
        args: ["--config", path, "src/valid.ts", "--dry-run"],
      });

      expect(files.code).toBe(0);
      expect(files.stdout).toContain("src/valid.ts");
      expect(checked.code).toBe(0);
      const plan = yield* decodeJson(PlanWithCoverage)(checked.stdout);
      expect(plan.evaluations).toHaveLength(2);
    }),
  );
  test(
    "invalid config artifacts retain diagnostics and exit status",
    runTest(function* () {
      yield* writeText(join(cwd, "bad.yaml"), "version: 1");
      const directory = join(cwd, "bad-artifacts");

      const result = yield* run({
        args: ["--config", "bad.yaml", "--artifacts", directory, "--dry-run"],
      });

      expect(result.code).toBe(2);
      expect(yield* readText(join(directory, "stderr.txt"))).toBe(
        result.stderr,
      );
      expect(yield* readText(join(directory, "exit-status.txt"))).toBe("2\n");
      expect(yield* exists(join(directory, "report.json"))).toBe(false);
    }),
  );
  test(
    "missing credential files remain explicit without reading unrelated variables",
    runTest(function* () {
      const result = yield* run({
        args: ["src/valid.ts", "--credential-file", "missing.env"],
      });

      expect(result.code).toBe(2);
      expect(result.stdout).toContain("Unable to read credential file");
    }),
  );
  test(
    "sampling flags fail rather than silently changing scope",
    runTest(function* () {
      const results = yield* Effect.forEach(
        [["--seed", "unused"], ["--stratify"], ["--sample", "0"]],
        (args) => run({ args }),
        { concurrency: "unbounded" },
      );

      for (const result of results) {
        expect(result.code).toBe(2);
      }
    }),
  );
  test(
    "an omitted sample seed is generated and recorded",
    runTest(function* () {
      const result = yield* run({ command: "files", args: ["--sample", "1"] });
      expect(result.code).toBe(0);
      const listed = yield* decodeJson(Listed)(result.stdout);
      expect(listed.seed).toMatch(/^[a-f0-9-]{36}$/);
      expect(listed.files).toHaveLength(1);
    }),
  );
  test(
    "empty diff refs and unsupported empty flags are rejected",
    runTest(function* () {
      const artifacts = join(cwd, "invalid-options-artifacts");

      for (const diff of ["--diff=", "--diff=--cached"]) {
        const checked = yield* run({
          args: [diff, "--dry-run", "--artifacts", artifacts],
        });

        expect(checked.code).toBe(2);
        expect(checked.stdout).toBe("");
        expect(yield* exists(artifacts)).toBe(false);
      }

      const listed = yield* run({ command: "files", args: ["--artifacts="] });
      expect(listed.code).toBe(2);

      const help = yield* run({
        args: ["--diff=", "--help", "--artifacts", artifacts],
      });

      expect(help.code).toBe(0);
      expect(help.stdout).toStartWith("Usage:");
      expect(yield* exists(artifacts)).toBe(false);
    }),
  );

  test(
    "explicit input paths do not silently skip a non-directory component",
    runTest(function* () {
      const listed = yield* run({
        command: "files",
        args: ["--config", "rules.yaml/../rules.yaml"],
      });

      const checked = yield* run({
        args: ["--config", "rules.yaml/../rules.yaml", "--dry-run"],
      });

      for (const result of [listed, checked]) {
        expect(result.code).toBe(2);
        expect(result.stdout).toBe("");
      }

      const credential = yield* run({
        args: ["src/valid.ts", "--credential-file", "rules.yaml/../rules.yaml"],
      });

      expect(credential.code).toBe(2);
      expect(credential.stdout).toContain("Unable to read credential file");
    }),
  );

  test(
    "failed Git diffs do not copy subprocess diagnostics into console or artifacts",
    runTest(function* () {
      const artifacts = join(cwd, "bad-diff-artifacts");

      const result = yield* run({
        args: [
          "--diff",
          "synthetic-local-revision-marker",
          "--artifacts",
          artifacts,
          "--dry-run",
        ],
      });

      expect(result.code).toBe(2);
      expect(result.stderr).toContain("git exited");
      expect(result.stderr).not.toContain("synthetic-local-revision-marker");
      expect(yield* readText(join(artifacts, "stderr.txt"))).toBe(
        result.stderr,
      );
    }),
  );

  test(
    "exit 2 leaves a complete large JSON payload on piped stdout",
    runTest(function* () {
      const large = "x".repeat(100_000);
      yield* writeText(
        join(cwd, "src/large.ts"),
        `function large() { return ${JSON.stringify(large)}; }`,
      );

      const result = yield* run({
        args: ["--dry-run", "src/large.ts", "src/broken.ts"],
      });

      expect(result.code).toBe(2);
      const plan = yield* decodeJson(PlanWithCoverage)(result.stdout);
      expect(plan.evaluations[0]?.state.code?.[0]).toContain(large);
      expect(result.stdout.endsWith("}\n")).toBe(true);
    }),
  );

  test(
    "compiled and linked source commands do not autoload dotenv values",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const tmp = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-packaged-dotenv-",
      });

      const exe = join(tmp, "mushy-lint");
      yield* runCommand({
        command: process.execPath,
        cwd: join(import.meta.dir, ".."),
        args: ["run", "build:bin", "--outfile", exe],
      });
      const cwd = join(tmp, "repo");
      const gitShim = join(tmp, "bin/git");
      yield* writeText(join(cwd, "rules.yaml"), CONFIG);
      yield* writeText(
        join(cwd, ".env"),
        "MUSHY_DOTENV_SENTINEL=local-synthetic-value\n",
      );
      yield* writeText(
        join(cwd, "src/valid.ts"),
        "function fixture() { return 1; }",
      );
      yield* runCommand({ command: "git", cwd, args: ["init", "-q"] });
      yield* writeText(
        gitShim,
        '#!/bin/sh\n[ -z "${MUSHY_DOTENV_SENTINEL:-}" ] || exit 19\nPATH="$MUSHY_BASE_PATH" exec git "$@"\n',
      );
      yield* fs.chmod(gitShim, 0o755);
      const realPath = process.env.PATH ?? "";
      yield* fs.symlink(process.execPath, join(tmp, "bin/bun"));
      const linked = join(tmp, "linked mushy-lint");

      const launch = yield* fs.realPath(
        join(import.meta.dir, "../src/launch.sh"),
      );

      yield* fs.symlink(relative(yield* fs.realPath(tmp), launch), linked);

      for (const command of [exe, linked]) {
        const result = yield* captureCommand({
          command,
          cwd,
          args: ["files", "-c", "rules.yaml"],
          env: {
            PATH: join(tmp, "bin"),
            MUSHY_BASE_PATH: realPath,
            MUSHY_DOTENV_SENTINEL: undefined,
          },
        });

        expect(result).toEqual({
          code: 0,
          stdout: "src/valid.ts\n",
          stderr: "",
        });
      }

      const checked = yield* captureCommand({
        command: exe,
        cwd,
        args: ["check", "-c", "rules.yaml", "--dry-run", "-f", "json"],
      });

      expect(checked.code).toBe(0);
      expect(checked.stderr).toBe("");
      const plan = yield* decodeJson(PlanWithCoverage)(checked.stdout);
      expect(plan.evaluations[0]?.location.file).toBe("src/valid.ts");
    }),
  );

  test(
    "terminal artifact failures do not mask the primary diagnostic",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-failed-outcome-",
      });

      yield* writeText(join(cwd, "bad.yaml"), "version: 1");
      const diagnostics: Array<string | Uint8Array> = [];

      const result = yield* runCli(cwd).pipe(
        Effect.provide([
          SecureRandom.layerWebCrypto,
          Stdio.layerTest({
            args: Effect.succeed([
              "check",
              "--config",
              "bad.yaml",
              "--artifacts",
              "output",
            ]),
            stderr: () =>
              Sink.forEach((chunk) =>
                Effect.sync(() => {
                  diagnostics.push(chunk);
                }),
              ),
          }),
        ]),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) =>
            fs.writeFileString(
              path.endsWith("/stderr.txt") ? dirname(path) : path,
              data,
              options,
            ),
        }),
        Effect.result,
      );

      expect(Result.isFailure(result)).toBe(true);
      expect(yield* exists(join(cwd, "output/exit-status.txt"))).toBe(false);
      expect(diagnostics.join("")).toContain('at ["version"]');
    }),
  );

  test(
    "blocked diagnostic output remains interruptible and leaves an interrupted artifact",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-stderr-backpressure-",
      });

      const writing = yield* Deferred.make<void>();
      yield* writeText(join(cwd, "bad.yaml"), "version: 1");

      const child = yield* Effect.forkChild(
        runCli(cwd).pipe(
          Effect.provide([
            SecureRandom.layerWebCrypto,
            Stdio.layerTest({
              args: Effect.succeed([
                "check",
                "--config",
                "bad.yaml",
                "--artifacts",
                "output",
              ]),
              stderr: () =>
                Sink.forEach(() =>
                  Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Effect.never),
                  ),
                ),
            }),
          ]),
        ),
      );

      yield* Deferred.await(writing);
      yield* Fiber.interrupt(child);
      const exit = yield* Fiber.await(child);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true,
      );
      expect(yield* readText(join(cwd, "output/exit-status.txt"))).toBe(
        "130\n",
      );
    }),
  );

  test(
    "stalled terminal storage times out without committing an exit marker",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const cwd = yield* fs.makeTempDirectoryScoped({
          prefix: "mushy-stalled-outcome-",
        });

        yield* writeText(join(cwd, "bad.yaml"), "version: 1");
        const stalled = yield* Deferred.make<void>();

        const fiber = yield* Effect.forkChild(
          runCli(cwd).pipe(
            Effect.provide([
              SecureRandom.layerWebCrypto,
              Stdio.layerTest({
                args: Effect.succeed([
                  "check",
                  "--config",
                  "bad.yaml",
                  "--artifacts",
                  "output",
                ]),
              }),
            ]),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (path, data, options) =>
                path.endsWith("/outcome.json")
                  ? Deferred.succeed(stalled, undefined).pipe(
                      Effect.andThen(Effect.never),
                    )
                  : fs.writeFileString(path, data, options),
            }),
          ),
        );

        yield* Deferred.await(stalled);
        yield* TestClock.adjust("6 seconds");
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* exists(join(cwd, "output/exit-status.txt"))).toBe(false);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );

  test(
    "a stalled staging write cannot publish a partial exit marker",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const cwd = yield* fs.makeTempDirectoryScoped({
          prefix: "mushy-stalled-status-",
        });

        yield* writeText(join(cwd, "bad.yaml"), "version: 1");
        const stalled = yield* Deferred.make<void>();

        const fiber = yield* Effect.forkChild(
          runCli(cwd).pipe(
            Effect.provide([
              SecureRandom.layerWebCrypto,
              Stdio.layerTest({
                args: Effect.succeed([
                  "check",
                  "--config",
                  "bad.yaml",
                  "--artifacts",
                  "output",
                ]),
              }),
            ]),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (path, data, options) => {
                const write = fs.writeFileString(path, data, options);

                if (path.endsWith("/exit-status.txt")) {
                  return fs
                    .writeFileString(path, "", options)
                    .pipe(
                      Effect.andThen(Deferred.succeed(stalled, undefined)),
                      Effect.andThen(Effect.never),
                    );
                }

                return write;
              },
            }),
          ),
        );

        yield* Deferred.await(stalled);
        expect(yield* exists(join(cwd, "output/exit-status.txt"))).toBe(false);
        yield* TestClock.adjust("6 seconds");
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
        expect(yield* exists(join(cwd, "output/exit-status.txt"))).toBe(false);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );

  test.each(["ENOTSUP", "EPERM"])(
    "publishes a complete marker when hard links return %s",
    runTest(function* (errorCode) {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-no-links-",
      });

      const link = () =>
        Effect.fail(
          PlatformError.badArgument({
            module: "FileSystem",
            method: "link",
            cause: { code: errorCode },
          }),
        );

      const commit = (code: number) =>
        writeTerminalArtifacts(directory, {}, code).pipe(
          Effect.provideService(FileSystem.FileSystem, { ...fs, link }),
          Effect.scoped,
        );

      yield* commit(2);
      expect(yield* readText(join(directory, "exit-status.txt"))).toBe("2\n");
      expect(yield* fs.readDirectory(directory)).toEqual(["exit-status.txt"]);
      const duplicate = yield* Effect.result(commit(0));
      expect(Result.isFailure(duplicate)).toBe(true);
      expect(yield* readText(join(directory, "exit-status.txt"))).toBe("2\n");
    }),
  );

  test(
    "SIGTERM exits even when the Effect finalizer cannot return",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-stalled-finalizer-",
      });

      const code = [
        'import { Effect } from "effect";',
        `import { runMain } from ${JSON.stringify(join(import.meta.dir, "../src/runtime.ts"))};`,
        `const ready = ${JSON.stringify(join(cwd, "ready"))};`,
        'runMain(Effect.void.pipe(Effect.onExit(() => Effect.promise(() => Bun.write(ready, "ready")).pipe(Effect.andThen(Effect.never)))));',
      ].join("\n");

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ["--no-env-file", "--eval", code], {
          cwd: join(import.meta.dir, ".."),
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "9 seconds",
        }),
      );

      yield* Effect.repeat(exists(join(cwd, "ready")), {
        schedule: Schedule.spaced("10 millis"),
        until: Boolean,
      }).pipe(Effect.timeout("2 seconds"));
      yield* child.kill({ killSignal: "SIGTERM", forceKillAfter: "9 seconds" });
      expect(Number(yield* child.exitCode)).toBe(143);
    }),
    12000,
  );

  test(
    "committed status returns even when scratch cleanup stalls",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "mushy-stalled-cleanup-",
        });

        const cleanupStarted = yield* Deferred.make<void>();

        const fiber = yield* Effect.forkChild(
          writeTerminalArtifacts(directory, {}, 2).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              remove: () =>
                Deferred.succeed(cleanupStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                ),
            }),
            Effect.scoped,
          ),
        );

        yield* Deferred.await(cleanupStarted);
        expect(yield* readText(join(directory, "exit-status.txt"))).toBe("2\n");
        yield* TestClock.adjust("2 seconds");
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );

  test(
    "broken stderr leaves JSON stdout empty",
    runTest(function* () {
      yield* writeText(join(cwd, "bad-output.yaml"), "version: 1");

      const result = yield* captureCommand({
        command: "sh",
        cwd,
        args: [
          "-c",
          'exec "$@" 2>&-',
          "fixture",
          process.execPath,
          "--no-env-file",
          cli,
          "check",
          "--config",
          "bad-output.yaml",
          "--format",
          "json",
          "--dry-run",
        ],
      });

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
    }),
  );

  test(
    "late interruption cannot change a status already committed to terminal artifacts",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-finalizing-",
      });

      const writingOutcome = yield* Deferred.make<void>();
      const finishOutcome = yield* Deferred.make<void>();
      yield* writeText(join(cwd, "bad.yaml"), "version: 1");
      let committed: number | undefined;

      const cli = yield* Effect.forkChild(
        runCli(cwd, (code) =>
          Effect.sync(() => {
            committed = code;
          }),
        ).pipe(
          Effect.provide([
            SecureRandom.layerWebCrypto,
            Stdio.layerTest({
              args: Effect.succeed([
                "check",
                "--config",
                "bad.yaml",
                "--artifacts",
                "output",
              ]),
            }),
          ]),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (path, data, options) => {
              const write = fs.writeFileString(path, data, options);

              return path.endsWith("/outcome.json")
                ? Deferred.succeed(writingOutcome, undefined).pipe(
                    Effect.andThen(Deferred.await(finishOutcome)),
                    Effect.andThen(write),
                  )
                : write;
            },
          }),
        ),
      );

      yield* Deferred.await(writingOutcome);

      const interrupt = yield* Effect.forkChild(Fiber.interrupt(cli), {
        startImmediately: true,
      });

      yield* Deferred.succeed(finishOutcome, undefined);
      yield* Fiber.join(interrupt);
      const exit = yield* Fiber.await(cli);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true,
      );
      expect(committed).toBe(2);
      expect(yield* readText(join(cwd, "output/exit-status.txt"))).toBe("2\n");
    }),
  );
  test(
    "the CLI records terminal artifacts when the planner does not accept work",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "mushy-worker-handshake-",
        });

        const entry = join(directory, "worker.ts");
        const artifacts = join(directory, "output");
        yield* writeText(entry, "onmessage = () => {}; postMessage([0]);");
        yield* writeText(join(directory, "mushy-lint.yaml"), CONFIG);
        yield* writeText(
          join(directory, "src/fixture.ts"),
          "function fixture() {}",
        );
        yield* runCommand({
          command: "git",
          cwd: directory,
          args: ["init", "-q"],
        });
        const spawned = yield* Deferred.make<void>();

        const layer = BunWorker.layer(() => {
          const worker = new Worker(entry);
          Deferred.doneUnsafe(spawned, Exit.void);

          return worker;
        });

        const fiber = yield* Effect.forkChild(
          runCli(directory).pipe(
            Effect.provide([
              layer,
              SecureRandom.layerWebCrypto,
              Stdio.layerTest({
                args: Effect.succeed([
                  "check",
                  "--dry-run",
                  "--artifacts",
                  artifacts,
                ]),
              }),
            ]),
          ),
        );

        yield* Deferred.await(spawned);
        yield* TestClock.adjust("6 seconds");
        expect(yield* Fiber.join(fiber)).toBe(2);
        expect(yield* readText(join(artifacts, "stderr.txt"))).toContain(
          "Source planner did not accept work.",
        );
        expect(yield* readText(join(artifacts, "exit-status.txt"))).toBe("2\n");
        expect(yield* exists(join(artifacts, "plan.json"))).toBe(false);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );
  test(
    "SIGTERM interrupts active tree-sitter extraction in the worker",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const workspace = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-worker-signal-",
      });

      const worker = join(workspace, "worker.ts");
      const entry = join(import.meta.dir, "../src/plan-worker-entry.ts");
      const planner = join(import.meta.dir, "../src/plan-worker.ts");
      const runtime = join(import.meta.dir, "../src/runtime.ts");
      const config = join(import.meta.dir, "../src/config.ts");
      yield* writeText(
        join(workspace, "src/work.ts"),
        "function work() { return 1; }",
      );
      yield* writeText(
        worker,
        [
          `import { Query } from ${JSON.stringify(import.meta.resolve("web-tree-sitter"))};`,
          "const matches = Query.prototype.matches;",
          "Query.prototype.matches = function (...args) {",
          "  process.kill(process.pid, 'SIGTERM');",
          "  return matches.apply(this, args);",
          "};",
          `await import(${JSON.stringify(entry)});`,
        ].join("\n"),
      );

      const script = [
        'import { BunWorker } from "@effect/platform-bun";',
        'import { Effect } from "effect";',
        `import { planInWorker } from ${JSON.stringify(planner)};`,
        `import { runMain } from ${JSON.stringify(runtime)};`,
        `import { parseConfig } from ${JSON.stringify(config)};`,
        `const layer = BunWorker.layer(() => new Worker(${JSON.stringify(worker)}));`,
        `const input = { cwd: ${JSON.stringify(
          workspace,
        )}, sampling: { mode: "all", candidates: 1, files: ["src/work.ts"] } };`,
        `runMain(parseConfig(${JSON.stringify(CONFIG)}).pipe(`,
        "  Effect.flatMap((config) => planInWorker({ ...input, config })),",
        "  Effect.provide(layer),",
        '  Effect.tap(() => Effect.sync(() => console.log("completed"))),',
        "));",
      ].join("\n");

      const result = yield* captureCommand({
        command: process.execPath,
        cwd: join(import.meta.dir, ".."),
        args: ["--no-env-file", "--eval", script],
      }).pipe(Effect.timeout("5 seconds"));

      expect(result.code).toBe(143);
      expect(result.stdout).toBe("");
    }),
  );
  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "%s records its own shell exit status",
    runTest(function* (signal, expected) {
      const fs = yield* FileSystem.FileSystem;

      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-posix-signal-",
      });

      const shim = join(cwd, "bin/git");
      yield* writeText(join(cwd, "mushy-lint.yaml"), CONFIG);
      yield* writeText(shim, "#!/bin/sh\nprintf ready > ready\nexec sleep 3\n");
      yield* fs.chmod(shim, 0o755);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          ["--no-env-file", cli, "check", "--dry-run", "--artifacts", "output"],
          {
            cwd,
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
            extendEnv: true,
            env: { PATH: `${join(cwd, "bin")}:${process.env.PATH ?? ""}` },
          },
        ),
      );

      yield* Effect.repeat(exists(join(cwd, "ready")), {
        schedule: Schedule.spaced("10 millis"),
        until: (value) => value,
      }).pipe(Effect.timeout("2 seconds"));
      yield* child.kill({ killSignal: signal, forceKillAfter: "1 second" });
      expect(Number(yield* child.exitCode)).toBe(expected);
      expect(yield* readText(join(cwd, "output/exit-status.txt"))).toBe(
        `${expected}\n`,
      );
    }),
  );
  test(
    "grammar inspection works without config or source checkout",
    runTest(function* () {
      const result = yield* captureCommand({
        command: process.execPath,
        args: ["--no-env-file", cli, "grammar", "--format", "json"],
        cwd,
      });

      expect(result.code).toBe(0);
      const grammars = yield* decodeJson(Grammars)(result.stdout);
      expect(grammars).toHaveLength(2);
      expect(
        grammars[0]?.nodes.some((node) => node.name === "function_declaration"),
      ).toBe(true);
      expect(grammars[1]?.fields).toContain("body");
    }),
  );
});
