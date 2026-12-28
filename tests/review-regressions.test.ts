import { Effect, Schema } from "effect";
import { readJson, runTest } from "./helpers.ts";
import { expect, test } from "bun:test";
import { reviewLedger } from "../src/artifacts.ts";
import { classifyPlan, planAnalysis } from "../src/check.ts";
import { parseConfig } from "../src/config.ts";
import type {
  Classification,
  ClassificationRun,
  ClassificationTask,
} from "../src/model.ts";

const Labels = Schema.Struct({
  examples: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      line: Schema.Int,
      rule: Schema.String,
      expectedYes: Schema.Boolean,
      expectedEligible: Schema.Boolean,
      expectedDecision: Schema.Literals(["address", "leave"]),
      reason: Schema.String,
    }),
  ),
});

const configText = `version: 2
fileSets:
  fixtures:
    include: ['review.ts']
targets:
  test:
    language: typescript
    root: code
    location: title
    query: |
      ((call_expression
        function: (identifier) @callee
        arguments: (arguments (string) @title (arrow_function))) @code
        (#eq? @callee "test"))
sections:
  - name: review
    language: typescript
    files: fixtures
    rules:
      - id: tests.title-describes-check
        target: test
        score: Does the test title describe what the assertions verify?
        review:
          yesMeans: desirable
      - id: comments.narrates-code
        target: comment
        score: Does comment merely narrate code?
        review:
          yesMeans: undesirable
`;

test(
  "labeled regression examples have real complete extraction and anchors",
  runTest(function* () {
    const labels = yield* readJson(
      Labels,
      new URL("./fixtures/review-labels.json", import.meta.url),
    );

    const config = yield* parseConfig(configText);

    const plan = yield* planAnalysis({
      config,
      cwd: new URL("./fixtures", import.meta.url).pathname,
      files: ["review.ts"],
    });

    expect(plan.results).toEqual([]);
    expect(plan.issues).toEqual([]);
    expect(plan.evaluations).toHaveLength(labels.examples.length);

    for (const label of labels.examples) {
      const evaluation = plan.evaluations.find(
        (item) =>
          item.rule === label.rule && item.location.startLine === label.line,
      );

      expect(evaluation !== undefined).toBe(label.expectedEligible);
      expect(evaluation?.state.code?.[0]).toContain(
        label.rule.startsWith("comments") ? "client.wait().catch" : "expect",
      );
    }

    const classifier: Classification = {
      provider: "fixture",
      model: "fixture",
      classify: (tasks: readonly ClassificationTask[]) =>
        Effect.sync<ClassificationRun>(() => {
          return {
            outcomes: tasks.map((task) => ({
              id: task.id,
              status: "evaluated",
              score: 0.89,
              executionId: "fixture",
            })),
            executions: [
              {
                id: "fixture",
                provider: "fixture",
                requestedModel: "fixture",
                attempts: 1,
                status: "succeeded",
              },
            ],
          };
        }),
    };

    const report = yield* classifyPlan({ plan, classification: classifier });
    const ledger = reviewLedger(report);
    expect(ledger).toHaveLength(3);
    expect(ledger.every((row) => row.decision === null)).toBe(true);
    expect(
      ledger.every(
        (row) => "score" in row.assessment && row.assessment.score === 0.89,
      ),
    ).toBe(true);
    expect(labels.examples[0]).toMatchObject({
      expectedYes: false,
      expectedDecision: "address",
    });
  }),
);

test("object equality cannot establish the key-order property in a test title", () => {
  const expected = { first: 1, second: 2 };
  const actual = { second: 2, first: 1 };
  expect(actual).toEqual(expected);
  expect(Object.keys(actual)).not.toEqual(Object.keys(expected));
});
