import type {
  AnalysisPlan,
  ClassificationRun,
  EvaluationResult,
} from "./model.ts";

export function joinOutcomes(plan: AnalysisPlan, run: ClassificationRun) {
  const outcomes = new Map<string, ClassificationRun["outcomes"][number][]>();
  const expected = new Set(plan.evaluations.map((evaluation) => evaluation.id));
  const executions = new Set(run.executions.map((execution) => execution.id));
  const issues = [...plan.issues];

  for (const outcome of run.outcomes) {
    if (!expected.has(outcome.id)) {
      issues.push({
        reason: "request_failed",
        message: `Classification returned unknown evaluation ID ${outcome.id}.`,
      });
      continue;
    }

    const items = outcomes.get(outcome.id) ?? [];
    items.push(outcome);
    outcomes.set(outcome.id, items);
  }

  const results: EvaluationResult[] = [...plan.results];

  for (const evaluation of plan.evaluations) {
    const answers = outcomes.get(evaluation.id) ?? [];
    const answer = answers[0];

    if (answers.length !== 1 || !answer) {
      results.push({
        ...evaluation,
        status: "not_evaluated",
        reason: "request_failed",
        message: "Classification returned missing or duplicate answers.",
      });
    } else if (answer.status === "not_evaluated") {
      results.push({
        ...evaluation,
        status: "not_evaluated",
        reason: answer.reason,
        message: answer.message,
      });
    } else if (
      !Number.isFinite(answer.score) ||
      answer.score < 0 ||
      answer.score > 1 ||
      !executions.has(answer.executionId)
    ) {
      results.push({
        ...evaluation,
        status: "not_evaluated",
        reason: "request_failed",
        message:
          "Classification returned an invalid score or execution attribution.",
      });
    } else {
      results.push({
        ...evaluation,
        status: "evaluated",
        score: answer.score,
        executionId: answer.executionId,
      });
    }
  }

  results.sort(
    (a, b) =>
      a.location.file.localeCompare(b.location.file) ||
      a.location.startIndex - b.location.startIndex ||
      a.id.localeCompare(b.id),
  );

  return { results, issues };
}
