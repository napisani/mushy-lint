import { joinOutcomes } from "../src/classification-outcomes.ts";
import type {
  AnalysisPlan,
  ClassificationOutcome,
  Evaluation,
} from "../src/model.ts";

type Case =
  | "missing"
  | "duplicate"
  | "unknown"
  | "bad-score"
  | "unknown-execution"
  | "valid";

let variant: Case = "valid";

export function observe(next: Case) {
  variant = next;
}

const location = {
  file: "fixture.ts",
  startLine: 1,
  endLine: 1,
  startColumn: 1,
  endColumn: 2,
  startIndex: 0,
  endIndex: 1,
};

function evaluation(id: string): Evaluation {
  return {
    id,
    section: "sample",
    rule: "coverage",
    target: "comment",
    location,
    root: null,
    question: "Fixture?",
    state: {},
  };
}

const plan: AnalysisPlan = {
  classification: { provider: "fixture", model: "test" },
  sampling: { mode: "all", candidates: 1, files: ["fixture.ts"] },
  rules: [],
  sources: [],
  results: [],
  issues: [],
  evaluations: [evaluation("one"), evaluation("two")],
  summary: { files: 1, targets: 2, excluded: 0 },
};

function outcome(
  id: string,
  score = 0.5,
  executionId = "run",
): ClassificationOutcome {
  return { id, status: "evaluated", score, executionId };
}

export function everyPlannedIdEndsInExactlyOneResult(): boolean {
  const outcomes = [outcome("one")];

  if (variant !== "missing") {
    outcomes.push(
      outcome(
        variant === "unknown" ? "outside" : "two",
        variant === "bad-score" ? 1.5 : 0.5,
        variant === "unknown-execution" ? "other" : "run",
      ),
    );
  }

  if (variant === "duplicate") {
    outcomes.push(outcome("two"));
  }

  const result = joinOutcomes(plan, {
    executions: [
      {
        id: "run",
        provider: "fixture",
        attempts: 1,
        requestedModel: "test",
        status: "succeeded",
      },
    ],
    outcomes,
  });

  return (
    result.results.map((item) => item.id).join() === "one,two" &&
    result.results.filter((item) => item.status === "evaluated").length ===
      (variant === "valid" ? 2 : 1) &&
    result.issues.length === Number(variant === "unknown")
  );
}
