import { decodeYaml } from "../src/text.ts";
import { FileSystem, Schema } from "effect";
import { captureCommand, runCommand } from "../src/command.ts";
import {
  AnalysisReport,
  type RuleRecord,
  type SourceLocation,
} from "../src/model.ts";
import {
  readJson,
  readText,
  runTest,
  suiteDirectory,
  writeText,
} from "./helpers.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { reviewLedger } from "../src/artifacts.ts";
import { formatResult } from "../src/report.ts";

let skill: string;
const directory = suiteDirectory("mushy-review-skill-");
let cwd: string;

beforeAll(
  runTest(function* () {
    cwd = yield* directory.create;
    skill = yield* readText(
      new URL(
        "../.agents/skills/mushy-lint-run-review/SKILL.md",
        import.meta.url,
      ),
    );
    yield* runCommand({ command: "git", cwd, args: ["init", "-q"] });
    yield* writeText(
      join(cwd, "bin/mushy-lint"),
      '#!/bin/sh\nexec "$BUN_BINARY" --no-env-file "$MUSHY_LINT_CLI_SOURCE" "$@"\n',
    );
    yield* FileSystem.FileSystem.use((fs) =>
      fs.chmod(join(cwd, "bin/mushy-lint"), 0o755),
    );
    yield* writeText(
      join(cwd, "mushy-lint.yaml"),
      `version: 2
classification:
  apiKeyEnv: MUSHY_REVIEW_TEST_MISSING_KEY
fileSets:
  source:
    include: ["src/**/*.ts"]
sections:
  - name: comments
    language: typescript
    files: source
    rules:
      - id: comments.reason
        target: comment
        score: Does comment explain a constraint in code?
`,
    );
    yield* writeText(
      join(cwd, "src/example.ts"),
      "// The remote service deduplicates retries with this key.\nfunction send(key: string) { return gateway(key); }\n",
    );
  }),
);

afterAll(
  runTest(function* () {
    yield* directory.close;
  }),
);

test(
  "run-review skill frontmatter declares the runtime dependencies",
  runTest(function* () {
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skill);

    const metadata = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        name: Schema.Literal("mushy-lint-run-review"),
        description: Schema.NonEmptyString.check(
          Schema.isMaxLength(1024),
          Schema.isPattern(/^[^<>]*$/),
        ),
        compatibility: Schema.NonEmptyString.check(Schema.isMaxLength(500)),
      }),
      { onExcessProperty: "error" },
    )(yield* decodeYaml(frontmatter?.[1] ?? ""));

    expect(metadata.compatibility).toContain("mushy-lint on PATH");
  }),
);

test(
  "documented capture command retains partial JSON, stderr, config, and exit status",
  runTest(function* () {
    const capture = /```bash\n(config=mushy-lint.yaml\n[\s\S]*?)\n```/.exec(
      skill,
    )?.[1];

    if (!capture) {
      throw new Error("Missing CLI capture example");
    }

    const { code, stdout, stderr } = yield* captureCommand({
      command: "bash",
      args: ["-e", "-c", `${capture}\nprintf '\n%s\n' "$review_dir"`],
      cwd,
      env: {
        PATH: `${join(cwd, "bin")}:${process.env.PATH ?? ""}`,
        BUN_BINARY: process.execPath,
        MUSHY_LINT_CLI_SOURCE: join(import.meta.dir, "../src/cli.ts"),
        MUSHY_REVIEW_TEST_MISSING_KEY: "",
        TMPDIR: cwd,
      },
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    const artifacts = stdout.trim().split("\n").at(-1);

    if (!artifacts) {
      throw new Error("Capture command did not return artifacts");
    }

    expect(yield* readText(join(artifacts, "exit-status.txt"))).toBe("2\n");
    expect(yield* readText(join(artifacts, "stderr.txt"))).toBe("");
    expect(yield* readText(join(artifacts, "config.yaml"))).toBe(
      yield* readText(join(cwd, "mushy-lint.yaml")),
    );

    const report = yield* readJson(
      AnalysisReport,
      join(artifacts, "report.json"),
    );

    expect(report.summary).toMatchObject({ requests: 0, notEvaluated: 1 });
    expect(report.results[0]).toMatchObject({
      status: "not_evaluated",
      reason: "request_failed",
    });
    expect(report.rules[0]?.score).toBe(
      "Does comment explain a constraint in code?",
    );
    expect(report.results[0]?.state.code?.[0]).toContain("gateway(key)");
  }),
);

const location: SourceLocation = {
  file: "src/example.ts",
  startLine: 1,
  endLine: 1,
  startColumn: 1,
  endColumn: 10,
  startIndex: 0,
  endIndex: 9,
};

const questions = [
  {
    section: "names",
    rule: "quality",
    score: "Does name accurately describe the operation performed by code?",
  },
  {
    section: "comments",
    rule: "quality",
    score: "Does comment merely restate code rather than explain a reason?",
  },
];

const rules = questions.map<RuleRecord>((question) => ({
  ...question,
  language: "typescript",
  target:
    question.section === "names"
      ? {
          kind: "query",
          name: "named_function",
          root: "code",
          location: "name",
          query: "(function_declaration name: (identifier) @name) @code",
        }
      : { kind: "comment", name: "comment" },
  includeIf: undefined,
  context: [],
  review: {
    yesMeans: question.section === "names" ? "desirable" : "undesirable",
    policy: [],
  },
  files: {
    section: { include: ["src/**/*.ts"], exclude: [] },
    ruleExcludes: [],
  },
}));

const report: AnalysisReport = {
  classification: { provider: "typesafe", model: "jev-1.13" },
  rules,
  sampling: {
    mode: "all",
    candidates: 2,
    files: ["src/example.ts", "src/broken.ts"],
  },
  sources: [],
  coverage: [],
  results: [
    {
      id: "evaluation-0",
      section: "names",
      rule: "quality",
      target: "named_function",
      location,
      root: location,
      state: {
        name: ["storeOrder"],
        code: ["function storeOrder(input: string) { return input.trim(); }"],
      },
      question: questions[0]?.score ?? "",
      status: "evaluated",
      score: 0.08,
      executionId: "execution-0",
    },
    {
      id: "evaluation-1",
      section: "comments",
      rule: "quality",
      target: "comment",
      location,
      root: location,
      state: {
        comment: ["The remote service deduplicates retries with this key."],
        code: ["function send(key: string) { return gateway(key); }"],
      },
      question: questions[1]?.score ?? "",
      status: "evaluated",
      score: 0.96,
      executionId: "execution-1",
    },
    {
      id: "evaluation-2",
      section: "comments",
      rule: "quality",
      target: "comment",
      location,
      root: null,
      state: { comment: ["No attached construct"], code: [] },
      question: questions[1]?.score ?? "",
      status: "not_evaluated",
      reason: "extraction_failed",
      message: "Comment has no attached construct.",
    },
  ],
  issues: [
    {
      file: "src/broken.ts",
      reason: "parse_error",
      message: "File has syntax errors; target coverage may be incomplete.",
    },
  ],
  executions: [
    {
      id: "execution-0",
      provider: "typesafe",
      requestedModel: "jev-1.13",
      attempts: 1,
      status: "succeeded",
    },
    {
      id: "execution-1",
      provider: "typesafe",
      requestedModel: "jev-1.13",
      attempts: 1,
      status: "succeeded",
    },
  ],
  summary: {
    files: 2,
    targets: 3,
    excluded: 1,
    eligible: 3,
    evaluated: 2,
    notEvaluated: 1,
    requests: 2,
    attempts: 2,
    inputTokens: null,
    outputTokens: null,
  },
};

test(
  "review contract matches live JSON and preserves question direction and unscored failures",
  runTest(function* () {
    const wire = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(AnalysisReport),
      {
        onExcessProperty: "error",
      },
    )(formatResult(report, "json"));

    const start = skill.indexOf("The top-level keys are:");
    const end = skill.indexOf("\nIn `rules`", start);

    const keys = [
      ...skill.slice(start, end).matchAll(/^\| `([^`]+)` \|/gm),
    ].map((match) => match[1] ?? "");

    expect(keys.sort()).toEqual(Object.keys(wire).sort());

    const joined = wire.results.map((result) => ({
      id: result.id,
      score: result.status === "evaluated" ? result.score : undefined,
      question: wire.rules.find(
        (entry) =>
          entry.section === result.section && entry.rule === result.rule,
      )?.score,
    }));

    expect(joined).toEqual([
      { id: "evaluation-0", score: 0.08, question: questions[0]?.score },
      { id: "evaluation-1", score: 0.96, question: questions[1]?.score },
      { id: "evaluation-2", score: undefined, question: questions[1]?.score },
    ]);
    expect(
      wire.results.every((result) => Object.hasOwn(result, "question")),
    ).toBe(true);
    expect(reviewLedger(report)).toHaveLength(report.results.length);
    expect(reviewLedger(report).every((row) => row.decision === null)).toBe(
      true,
    );
    expect(Object.hasOwn(wire.results[2] ?? {}, "score")).toBe(false);
  }),
);
