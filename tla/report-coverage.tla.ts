import type {
  AnalysisPlan,
  Evaluation,
  EvaluationResult,
  RuleRecord,
} from "../src/model.ts";
import { ruleCoverage } from "../src/report.ts";

type Outcome = "queued" | "evaluated" | "not_evaluated" | "excluded";

let first: Outcome = "queued";
let second: Outcome = "queued";
let sameSection = false;

export function collect(a: Outcome, b: Outcome, together: boolean) {
  first = a;
  second = b;
  sameSection = together;
}

function rule(section: string): RuleRecord {
  return {
    section,
    rule: "evidence",
    language: "typescript",
    score: "Has evidence?",
    target: { kind: "comment", name: "comment" },
    context: [],
    review: { yesMeans: "neutral", policy: [] },
    files: { section: { include: [], exclude: [] }, ruleExcludes: [] },
  };
}

function evaluation(id: string, section: string): Evaluation {
  return {
    id,
    section,
    rule: "evidence",
    target: "comment",
    location: {
      file: "a.ts",
      startLine: 1,
      endLine: 1,
      startColumn: 1,
      endColumn: 2,
      startIndex: 0,
      endIndex: 1,
    },
    root: null,
    state: {},
    question: "Has evidence?",
  };
}

function coverage() {
  const sections = ["first", sameSection ? "first" : "second"];

  const plan: AnalysisPlan = {
    classification: { provider: "fixture", model: "fixture" },
    sampling: { mode: "all", files: ["a.ts"], candidates: 1 },
    sources: [
      {
        file: "a.ts",
        sha256: null,
        bytes: null,
        targets: 2,
        exclusions: [],
      },
    ],
    rules: [rule("first"), rule("second")],
    evaluations: [],
    results: [],
    issues: [],
    summary: { files: 1, targets: 2, excluded: 0 },
  };

  [first, second].forEach((outcome, index) => {
    const input = evaluation(String(index), sections[index] ?? "second");

    if (outcome === "queued") {
      plan.evaluations.push(input);
    }

    if (outcome === "excluded") {
      plan.sources[0]?.exclusions.push({
        section: input.section,
        rule: input.rule,
        count: 1,
      });
    }

    if (outcome === "evaluated") {
      plan.results.push({
        ...input,
        status: outcome,
        score: 0,
        executionId: "fixture",
      });
    }

    if (outcome === "not_evaluated") {
      plan.results.push({
        ...input,
        status: outcome,
        reason: "request_failed",
        message: "fixture",
      });
    }
  });

  const terminal: EvaluationResult[] = plan.results;

  return {
    planned: ruleCoverage(plan),
    terminal: ruleCoverage(plan, terminal),
  };
}

export function eachTargetBelongsToOneSection(): boolean {
  const { planned } = coverage();
  const [a, b] = planned;

  return (
    a?.eligible ===
      Number(first !== "excluded") +
        Number(sameSection && second !== "excluded") &&
    b?.eligible === Number(!sameSection && second !== "excluded") &&
    planned.reduce((sum, row) => sum + row.eligible + row.excluded, 0) === 2
  );
}

export function terminalReportKeepsSuccessAndFailureSeparate(): boolean {
  const { terminal } = coverage();

  return (
    terminal.every(
      (row) => row.eligible === row.evaluated + row.notEvaluated,
    ) &&
    terminal.reduce((sum, row) => sum + row.evaluated, 0) ===
      Number(first === "evaluated") + Number(second === "evaluated") &&
    terminal.reduce((sum, row) => sum + row.notEvaluated, 0) ===
      Number(first === "not_evaluated") + Number(second === "not_evaluated")
  );
}
