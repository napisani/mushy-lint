import { Effect, FileSystem } from "effect";
import {
  CONFIG,
  decodeJson,
  runTest,
  suiteDirectory,
  writeText,
} from "./helpers.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { classifyPlan, planAnalysis } from "../src/check.ts";
import {
  createClassification,
  planClassification,
} from "../src/classification.ts";
import { decodeClassificationConfig, parseConfig } from "../src/config.ts";
import type {
  ClassificationBatch,
  ClassificationProvider,
  ProviderResponse,
} from "../src/jev.ts";
import {
  AnalysisReport,
  type Classification,
  type ClassificationRun,
  type ClassificationTask,
} from "../src/model.ts";
import { formatPlanText, formatResult } from "../src/report.ts";

const directory = suiteDirectory("mushy-analysis-");
let cwd: string;

const source = `function outer() {
  return function inner() {
    try { send(); } catch { log(); }
  };
}
function plain() { return 1; }
`;

beforeAll(
  runTest(function* () {
    cwd = yield* directory.create;
    yield* writeText(join(cwd, "src/a.ts"), source);
    yield* writeText(join(cwd, "src/b.ts"), source);
    yield* writeText(join(cwd, "src/skip/a.ts"), source);
  }),
);

afterAll(
  runTest(function* () {
    yield* directory.close;
  }),
);

const plan = Effect.fnUntraced(function* (text = CONFIG, files = ["src/a.ts"]) {
  return yield* planAnalysis({ config: yield* parseConfig(text), cwd, files });
});

function fakeClassification(provider = "test"): Classification {
  return {
    provider,
    model: "test",
    classify: (tasks: readonly ClassificationTask[]) =>
      Effect.sync<ClassificationRun>(() => {
        return {
          outcomes: tasks.map((task) => ({
            id: task.id,
            status: "evaluated",
            score: 0.1,
            executionId: "test",
          })),
          executions: [
            {
              id: "test",
              provider,
              requestedModel: "test",
              returnedModel: "test",
              attempts: 1,
              status: "succeeded",
              usage: { inputTokens: 5, outputTokens: 0 },
            },
          ],
        };
      }),
  };
}

describe("source analysis", () => {
  test(
    "includes nested functions and searches their full subtrees",
    runTest(function* () {
      const result = yield* plan(CONFIG, [
        "src/a.ts",
        "src/skip/a.ts",
        "src/a.ts",
      ]);

      expect(result.issues).toEqual([]);
      expect(
        result.evaluations.filter((evaluation) => evaluation.rule === "catch"),
      ).toHaveLength(2);
      expect(
        result.evaluations.filter(
          (evaluation) => evaluation.rule === "purpose",
        ),
      ).toHaveLength(3);
      expect(result.summary).toEqual({ files: 1, targets: 3, excluded: 1 });
      expect(result.evaluations[0]?.state.code?.[0]).toContain(
        "function inner",
      );
    }),
  );
  test(
    "diff eligibility follows captured evidence rather than reporting location",
    runTest(function* () {
      const config = yield* parseConfig(
        CONFIG.replace("root: code", "root: code\n    location: name")
          .replace(
            "(function_declaration) @code",
            "(function_declaration name: (identifier) @name) @code\n      (function_expression name: (identifier) @name) @code",
          )
          .replace(
            "      (function_expression) @code\n      (arrow_function) @code\n      (method_definition) @code\n",
            "",
          ),
      );

      const result = yield* planAnalysis({
        config,
        cwd,
        files: ["src/a.ts"],
        changed: new Map([["src/a.ts", [{ start: 3, end: 3 }]]]),
      });

      expect(
        result.evaluations.filter((evaluation) => evaluation.rule === "catch"),
      ).toHaveLength(2);
      expect(result.evaluations[0]?.location.startLine).toBe(1);
      expect(result.evaluations[0]?.state.name).toEqual(["outer"]);
    }),
  );
  test(
    "unavailable context blocks inference but not unrelated rules",
    runTest(function* () {
      const result = yield* plan(
        CONFIG.replace(
          "id: catch",
          "id: catch\n        context: [candidate_types]",
        ),
      );

      expect(result.results).toHaveLength(2);
      expect(
        result.results.every(
          (item) =>
            item.status === "not_evaluated" &&
            item.reason === "context_unavailable",
        ),
      ).toBe(true);
      expect(result.evaluations).toHaveLength(3);
    }),
  );
  test(
    "invalid queries are issues rather than clean coverage",
    runTest(function* () {
      const result = yield* plan(
        CONFIG.replace("(function_declaration) @code", "(not_a_node) @code"),
      );

      expect(result.issues[0]?.reason).toBe("extraction_failed");
      expect(result.evaluations).toEqual([]);
    }),
  );
  test(
    "missing root in an alternative is rejected even with no matching source",
    runTest(function* () {
      const result = yield* plan(
        CONFIG.replace("(arrow_function) @code", "(arrow_function) @other"),
      );

      expect(result.issues[0]?.message).toContain("every pattern");
    }),
  );
  test(
    "deleted or unreadable files remain visible",
    runTest(function* () {
      const result = yield* plan(CONFIG, ["src/deleted.ts"]);
      expect(result.issues[0]?.file).toBe("src/deleted.ts");
    }),
  );
  test(
    "source planning rejects aliases without retaining their targets",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;

      const outside = yield* fs.makeTempDirectoryScoped({
        prefix: "mushy-other-root-",
      });

      const sourcePath = join(outside, "other.ts");
      yield* writeText(
        sourcePath,
        "function notInScope() { return 'fixture evidence'; }",
      );
      yield* fs.symlink(sourcePath, join(cwd, "src/link.ts"));
      yield* fs.symlink(outside, join(cwd, "src/alias"));

      const result = yield* plan(CONFIG, [
        "src/a.ts",
        "src/link.ts",
        "src/alias/other.ts",
      ]);

      expect(result.issues.map((issue) => [issue.file, issue.reason])).toEqual([
        ["src/alias/other.ts", "extraction_failed"],
        ["src/link.ts", "extraction_failed"],
      ]);
      expect(
        result.evaluations.every((row) => row.location.file === "src/a.ts"),
      ).toBe(true);
      expect(result.sources.filter((row) => row.sha256 === null)).toHaveLength(
        2,
      );
    }),
  );
  test(
    "case-insensitive spellings are not mistaken for symlink aliases",
    runTest(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spelling = "src/A.ts";
      const matches = yield* fs.exists(join(cwd, spelling));
      const result = yield* plan(CONFIG, [spelling]);

      if (matches) {
        expect(result.issues).toEqual([]);
        expect(result.evaluations).toHaveLength(5);
      } else {
        expect(result.issues[0]).toMatchObject({
          file: spelling,
          reason: "extraction_failed",
        });
        expect(result.evaluations).toEqual([]);
      }
    }),
  );
  test(
    "failed-source metadata and issues also consume the plan budget",
    runTest(function* () {
      const empty = yield* plan(CONFIG, []);
      const config = yield* parseConfig(CONFIG);
      config.maxPlanBytes = Buffer.byteLength(JSON.stringify(empty)) + 200;

      const files = Array.from(
        { length: 20 },
        (_, index) => `src/missing-${index}.ts`,
      );

      const result = yield* planAnalysis({ config, cwd, files });
      expect(result.sources.length).toBeGreaterThan(0);
      expect(result.sources.length).toBeLessThan(files.length);
      expect(result.sources.every((file) => file.sha256 === null)).toBe(true);
      expect(
        result.issues.some((issue) => issue.reason === "input_too_large"),
      ).toBe(true);
    }),
  );
  test(
    "retained failure rows charge their diagnostics against the plan budget",
    runTest(function* () {
      const text = CONFIG.replace(
        "id: catch",
        `id: catch\n        context: [${"x".repeat(2000)}]`,
      );

      const empty = yield* plan(text, []);
      const config = yield* parseConfig(text);
      config.maxPlanBytes = Buffer.byteLength(JSON.stringify(empty)) + 1000;
      const result = yield* planAnalysis({ config, cwd, files: ["src/a.ts"] });
      expect(result.results).toEqual([]);
      expect(result.issues[0]).toMatchObject({ reason: "input_too_large" });
    }),
  );
  test(
    "plan size limit makes incomplete coverage explicit",
    runTest(function* () {
      const config = yield* parseConfig(CONFIG);
      config.maxPlanBytes = 1;
      const result = yield* planAnalysis({ config, cwd, files: ["src/a.ts"] });
      expect(result.issues[0]?.reason).toBe("input_too_large");
    }),
  );
});

describe("inference and reporting", () => {
  test(
    "preserves raw low scores, excludes interpretation, and allows provider replay",
    runTest(function* () {
      const evidence = yield* plan();

      const first = yield* classifyPlan({
        plan: evidence,
        classification: fakeClassification(),
      });

      const second = yield* classifyPlan({
        plan: evidence,
        classification: fakeClassification(),
      });

      expect(second).toEqual(first);
      expect(first.summary).toMatchObject({
        evaluated: 5,
        notEvaluated: 0,
        requests: 1,
        inputTokens: 5,
      });
      expect(
        first.results.every(
          (result) => result.status === "evaluated" && result.score === 0.1,
        ),
      ).toBe(true);
      const json = formatResult(first, "json");
      expect(json).not.toContain("confidence");
      expect(json).not.toContain("violation");
      expect(json).toContain('"question":');
      expect(first.rules[0]?.includeIf).toMatchObject({
        name: "catches",
        query: "(try_statement handler: (catch_clause))\n",
      });
      expect(first.coverage).toEqual([
        {
          section: "ts",
          rule: "catch",
          eligible: 2,
          evaluated: 2,
          notEvaluated: 0,
          excluded: 1,
        },
        {
          section: "ts",
          rule: "purpose",
          eligible: 3,
          evaluated: 3,
          notEvaluated: 0,
          excluded: 0,
        },
      ]);
      expect(first.sources[0]?.sha256).toHaveLength(64);
      expect(formatPlanText(evidence)).toContain("dry run, nothing sent");

      const alternate = yield* classifyPlan({
        plan: evidence,
        classification: fakeClassification("alternate"),
      });

      expect(alternate.classification).toEqual({
        provider: "alternate",
        model: "test",
      });
      expect(evidence.classification.provider).toBe("typesafe");
    }),
  );
  test(
    "coalesces questions and exact evidence across distinct source locations",
    runTest(function* () {
      const evidence = yield* plan(CONFIG, ["src/a.ts", "src/b.ts"]);
      let calls = 0;

      const provider: ClassificationProvider = {
        name: "test",
        model: "test",
        classify: (batch: ClassificationBatch) =>
          Effect.sync<ProviderResponse>(() => {
            calls++;

            return {
              model: "test",
              scores: new Map(
                [...batch.questions.keys()].map((id) => [id, 0.92]),
              ),
              failures: new Map(),
              usage: { inputTokens: 10, outputTokens: 0 },
            };
          }),
      };

      const classification = yield* createClassification({
        config: decodeClassificationConfig({ retries: 0 }),
        provider,
      });

      const replay: Effect.Effect<AnalysisReport> = classifyPlan({
        plan: evidence,
        classification,
      });

      const result = yield* replay;
      expect(calls).toBe(3);
      expect(result.results).toHaveLength(10);
      expect(result.summary.inputTokens).toBe(30);
      expect(
        new Set(result.results.map((item) => item.location.file)).size,
      ).toBe(2);
    }),
  );
  test(
    "token totals outside the safe integer range stay unknown in a decodable report",
    runTest(function* () {
      const evidence = yield* plan();

      const provider: ClassificationProvider = {
        name: "test",
        model: "test",
        classify: (batch) =>
          Effect.succeed({
            model: "test",
            scores: new Map([...batch.questions.keys()].map((id) => [id, 0.5])),
            failures: new Map(),
            usage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 2 },
          }),
      };

      const classification = yield* createClassification({
        config: decodeClassificationConfig({}),
        provider,
      });

      const report = yield* classifyPlan({ plan: evidence, classification });

      const decoded = yield* decodeJson(AnalysisReport)(
        formatResult(report, "json"),
      );

      expect(decoded.executions).toHaveLength(3);
      expect(decoded.executions[0]?.usage).toEqual({
        inputTokens: Number.MAX_SAFE_INTEGER,
        outputTokens: 2,
      });
      expect(decoded.summary).toMatchObject({
        inputTokens: null,
        outputTokens: 6,
        evaluated: 5,
      });
    }),
  );
  test(
    "reserved capture names do not change the evidence payload budget",
    runTest(function* () {
      const config = yield* parseConfig(
        CONFIG.replace(
          "(function_declaration) @code",
          "(function_declaration name: (identifier) @__proto__) @code",
        ),
      );

      yield* writeText(
        join(cwd, "src/reserved-capture.ts"),
        `function ${"x".repeat(70)}() {}`,
      );

      const evidence = yield* planAnalysis({
        config,
        cwd,
        files: ["src/reserved-capture.ts"],
      });

      expect(evidence.evaluations).toHaveLength(1);

      const evaluation = evidence.evaluations[0];

      if (evaluation === undefined) {
        throw new Error("fixture has no evaluation");
      }

      expect(Object.hasOwn(evaluation.state, "__proto__")).toBe(false);
      expect(evaluation.state.code).toHaveLength(1);

      const planned = yield* planClassification([evaluation], {
        ...config.classification,
        maxInputBytes: 256,
      });

      expect(planned.batches).toHaveLength(1);
    }),
  );
  test(
    "missing, invalid, duplicate, and unknown outcome IDs are not silently accepted",
    runTest(function* () {
      const evidence = yield* plan();
      const first = evidence.evaluations[0];

      if (!first) {
        throw new Error("fixture has no evaluations");
      }

      const classification: Classification = {
        provider: "test",
        model: "test",
        classify: () =>
          Effect.sync<ClassificationRun>(() => {
            return {
              outcomes: [
                {
                  id: first.id,
                  status: "evaluated",
                  score: 2,
                  executionId: "bad",
                },
                {
                  id: first.id,
                  status: "evaluated",
                  score: 0.5,
                  executionId: "bad",
                },
                {
                  id: "unknown",
                  status: "evaluated",
                  score: 0.5,
                  executionId: "bad",
                },
              ],
              executions: [],
            };
          }),
      };

      const result = yield* classifyPlan({ plan: evidence, classification });
      expect(result.summary.notEvaluated).toBe(5);
      expect(result.issues).toHaveLength(1);
      expect(
        result.results.every((item) => !Object.hasOwn(item, "score")),
      ).toBe(true);
    }),
  );
});
