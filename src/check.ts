import { Effect, FileSystem, Result, Schema } from "effect";
import { Glob } from "bun";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Tree } from "web-tree-sitter";
import type { Config, Rule, Section } from "./config.ts";
import { compileFiles, matchesFiles, selectPlan, stratifiedFiles } from "./files.ts";
import { type ChangedLines, overlaps } from "./git.ts";
import { Probability } from "./model.ts";
import type {
  AnalysisPlan,
  AnalysisReport,
  Classification,
  ClassificationRun,
  Evaluation,
  EvaluationResult,
  Failure,
  Sampling,
  SourceRecord,
} from "./model.ts";
import { ruleCoverage } from "./report.ts";
import { createSourceParser } from "./parser.ts";
import { createTargetExtractor, type ExtractedTarget, sourceLocation, type TargetExtractor } from "./targets.ts";

interface CompiledSection {
  section: Section;
  files: ReturnType<typeof compileFiles>;
  ruleExcludes: Map<Rule, Glob[]>;
}

interface Planning {
  plan: AnalysisPlan;
  config: Config;
  extractor: TargetExtractor;
  retainedBytes: number;
}

function inScope(target: ExtractedTarget, changed: ChangedLines | null, file: string): boolean {
  const ranges = changed?.get(file);

  return !changed ||
    (ranges !== undefined &&
      target.evidence.some((node) => overlaps(ranges, node.startPosition.row + 1, node.endPosition.row + 1)));
}

type Selection = { status: "excluded" } | { status: "included"; failure?: Failure };

const selectRule = Effect.fnUntraced(
  function* (
    input: { target: ExtractedTarget; rule: Rule; tree: Tree; extractor: TargetExtractor },
  ): Effect.fn.Return<Selection> {
    let failure = input.target.failure;

    if (input.target.root === null) {
      return {
        status: "included",
        failure: failure ?? { reason: "extraction_failed", message: "Target has no root." },
      };
    }

    if (!failure && input.rule.includeIf) {
      const qualified = yield* Effect.result(
        input.extractor.qualifies(input.tree, input.target.root, input.rule.includeIf.query),
      );

      if (Result.isFailure(qualified)) {
        failure = { reason: "extraction_failed", message: `includeIf: ${qualified.failure.message}` };
      } else if (!qualified.success) {
        return { status: "excluded" };
      }
    }

    if (!failure && input.rule.context.length > 0) {
      failure = {
        reason: "context_unavailable",
        message: `Unsupported required context: ${input.rule.context.join(", ")}`,
      };
    }

    return { status: "included", failure };
  },
);

const appendTarget = Effect.fnUntraced(
  function* (
    input: {
      planning: Planning;
      compiled: CompiledSection;
      targetName: string;
      target: ExtractedTarget;
      tree: Tree;
      file: string;
      source: SourceRecord;
    },
  ) {
    const { planning, compiled, targetName, target, tree, file, source } = input;
    const { plan } = planning;
    plan.summary.targets++;
    source.targets++;

    for (const rule of compiled.section.rules.filter((item) => item.target === targetName)) {
      const selection = compiled.ruleExcludes.get(rule)?.some((glob) => glob.match(file))
        ? { status: "excluded" } as const
        : yield* selectRule({ target, rule, tree, extractor: planning.extractor });

      if (selection.status === "excluded") {
        plan.summary.excluded++;

        const exclusion = source.exclusions.find((item) =>
          item.section === compiled.section.name && item.rule === rule.id
        );

        if (exclusion) {
          exclusion.count++;
        } else {
          source.exclusions.push({ section: compiled.section.name, rule: rule.id, count: 1 });
        }

        continue;
      }

      const evaluation: Evaluation = {
        id: `evaluation-${plan.evaluations.length + plan.results.length}`,
        section: compiled.section.name,
        rule: rule.id,
        target: targetName,
        location: target.location,
        root: target.root ? sourceLocation(file, target.root) : null,
        state: target.state,
        question: rule.score,
      };

      const failure = selection.failure === undefined
        ? undefined
        : { ...evaluation, status: "not_evaluated", ...selection.failure } satisfies EvaluationResult;

      planning.retainedBytes += Buffer.byteLength(JSON.stringify(failure ?? evaluation));

      if (planning.retainedBytes > planning.config.maxPlanBytes) {
        plan.issues.push({
          reason: "input_too_large",
          message: "Analysis plan exceeds maxPlanBytes; remaining coverage is incomplete.",
        });

        return false;
      }

      if (failure) {
        plan.results.push(failure);
      } else {
        plan.evaluations.push(evaluation);
      }
    }

    return true;
  },
);

const appendFile = Effect.fnUntraced(
  function* (
    input: {
      planning: Planning;
      matching: CompiledSection[];
      tree: Tree;
      file: string;
      changed: ChangedLines | null;
      source: SourceRecord;
    },
  ) {
    const { planning, matching, tree, file, changed, source } = input;

    if (tree.rootNode.hasError) {
      planning.plan.issues.push({
        file,
        reason: "parse_error",
        message: "File has syntax errors; target coverage may be incomplete.",
      });
    }

    const extracted = new Map<string, ExtractedTarget[]>();

    for (const compiled of matching) {
      for (const targetName of new Set(compiled.section.rules.map((rule) => rule.target))) {
        const definition = Object.hasOwn(planning.config.targets, targetName)
          ? planning.config.targets[targetName]
          : undefined;

        const key = JSON.stringify(definition ?? "comment");
        let targets = extracted.get(key);

        if (!targets) {
          const result = yield* Effect.result(planning.extractor.extract(file, tree, definition));

          if (Result.isFailure(result)) {
            planning.plan.issues.push({
              file,
              section: compiled.section.name,
              reason: "extraction_failed",
              message: `Target ${targetName}: ${result.failure.message}`,
            });
            continue;
          }

          targets = result.success;
          extracted.set(key, targets);
        }

        for (const target of targets) {
          if (
            inScope(target, changed, file) &&
            !(yield* appendTarget({ planning, compiled, targetName, target, tree, file, source }))
          ) {
            return false;
          }
        }
      }
    }

    return true;
  },
);

class SourceScopeError extends Schema.TaggedError<SourceScopeError>()("SourceScopeError", { message: Schema.String }) {}

const readSource = Effect.fnUntraced(function* (input: { cwd: string; file: string }) {
  const fs = yield* FileSystem.FileSystem;
  const { cwd, file } = input;
  const path = resolve(cwd, file);
  const local = relative(cwd, path);

  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    return yield* new SourceScopeError({ message: "Source path is outside the analysis directory." });
  }

  const components = local.split(sep);
  let validated = cwd;

  for (const [index, component] of components.entries()) {
    validated = join(validated, component);
    const info = yield* fs.lstat(validated);

    if (info.type !== (index === components.length - 1 ? "File" : "Directory")) {
      return yield* new SourceScopeError({ message: "Source is not a regular file at its listed path." });
    }
  }

  return yield* fs.readFile(path);
});

export const planAnalysis = Effect.fn("Source.plan")(function* (input: {
  config: Config;
  cwd: string;
  files: readonly string[];
  changed?: ChangedLines | null;
}) {
  const plan: AnalysisPlan = {
    classification: { provider: input.config.classification.provider, model: input.config.classification.model },
    sampling: { mode: "all", candidates: 0, files: [] },
    rules: input.config.sections.flatMap((section) =>
      section.rules.map((rule) => {
        const definition = Object.hasOwn(input.config.targets, rule.target)
          ? input.config.targets[rule.target]
          : undefined;

        return {
          section: section.name,
          rule: rule.id,
          language: section.language,
          score: rule.score,
          target: definition
            ? { kind: "query" as const, name: rule.target, ...definition }
            : { kind: "comment" as const, name: rule.target },
          includeIf: rule.includeIf,
          context: rule.context,
          review: rule.review,
          files: { section: section.files, ruleExcludes: rule.files?.exclude ?? [] },
        };
      })
    ),
    sources: [],
    evaluations: [],
    results: [],
    issues: [],
    summary: { files: 0, targets: 0, excluded: 0 },
  };

  const compiled = input.config.sections.map((section): CompiledSection => ({
    section,
    files: compileFiles(section.files),
    ruleExcludes: new Map(
      section.rules.map((rule) => [rule, (rule.files?.exclude ?? []).map((pattern) => new Glob(pattern))]),
    ),
  }));

  const retainedBytes = Buffer.byteLength(JSON.stringify(plan));

  if (retainedBytes > input.config.maxPlanBytes) {
    plan.issues.push({
      reason: "input_too_large",
      message: "Analysis plan exceeds maxPlanBytes; coverage is incomplete.",
    });

    return plan;
  }

  const parser = yield* createSourceParser();
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.realPath(input.cwd);

  const planning: Planning = { plan, config: input.config, extractor: yield* createTargetExtractor(), retainedBytes };

  for (const file of [...new Set(input.files)].sort()) {
    const matching = compiled.filter((section) => matchesFiles(section.files, file));

    if (matching.length === 0 || (input.changed && !input.changed.has(file))) {
      continue;
    }

    plan.summary.files++;
    const source: SourceRecord = { file, sha256: null, bytes: null, targets: 0, exclusions: [] };
    plan.sources.push(source);
    const issuesBefore = plan.issues.length;

    const keepPlanning = yield* Effect.gen(function* () {
      const read = yield* Effect.result(readSource({ cwd, file }));

      if (Result.isFailure(read)) {
        plan.issues.push({ file, reason: "extraction_failed", message: read.failure.message });

        return true;
      }

      const bytes = read.success;
      source.sha256 = createHash("sha256").update(bytes).digest("hex");
      source.bytes = bytes.length;
      const parsed = yield* Effect.result(parser.parse({ file, source: Buffer.from(bytes).toString("utf8") }));

      if (Result.isFailure(parsed)) {
        plan.issues.push({ file, reason: "extraction_failed", message: parsed.failure.message });

        return true;
      }

      const tree = parsed.success;

      if (!tree) {
        plan.issues.push({ file, reason: "extraction_failed", message: "No supported grammar parsed this file." });

        return true;
      }

      return yield* appendFile({ planning, matching, tree, file, changed: input.changed ?? null, source });
    }).pipe(Effect.scoped);

    planning.retainedBytes += Buffer.byteLength(JSON.stringify(source)) +
      Buffer.byteLength(JSON.stringify(plan.issues.slice(issuesBefore)));

    if (!keepPlanning) {
      break;
    }

    if (planning.retainedBytes > input.config.maxPlanBytes) {
      plan.issues.push({
        reason: "input_too_large",
        message: "Analysis plan exceeds maxPlanBytes; remaining coverage is incomplete.",
      });
      break;
    }
  }

  plan.sampling = { mode: "all", candidates: plan.sources.length, files: plan.sources.map((source) => source.file) };

  return plan;
}, Effect.scoped);

/** Produce the requested sample before transferring the plan out of the planner. */
export const planSample = Effect.fn("Source.sample")(function* (
  input: Omit<Parameters<typeof planAnalysis>[0], "files"> & { sampling: Sampling },
) {
  const { sampling } = input;
  const plan = yield* planAnalysis({ ...input, files: sampling.files });

  if (sampling.mode === "rule-stratified") {
    const files = stratifiedFiles({ plan, count: sampling.requested, seed: sampling.seed });

    return { ...selectPlan(plan, files), sampling: { ...sampling, files } };
  }

  return { ...plan, sampling };
});

const validScore = Schema.is(Probability);

function joinOutcomes(plan: AnalysisPlan, run: ClassificationRun) {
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
      results.push({ ...evaluation, status: "not_evaluated", reason: answer.reason, message: answer.message });
    } else if (!validScore(answer.score) || !executions.has(answer.executionId)) {
      results.push({
        ...evaluation,
        status: "not_evaluated",
        reason: "request_failed",
        message: "Classification returned an invalid score or execution attribution.",
      });
    } else {
      results.push({ ...evaluation, status: "evaluated", score: answer.score, executionId: answer.executionId });
    }
  }

  results.sort((a, b) =>
    a.location.file.localeCompare(b.location.file) || a.location.startIndex - b.location.startIndex ||
    a.id.localeCompare(b.id)
  );

  return { results, issues };
}

export const classifyPlan = Effect.fn("Classification.report")(
  function* <R>(
    input: { plan: AnalysisPlan; classification: Classification<R>; signal?: AbortSignal },
  ): Effect.fn.Return<AnalysisReport, never, R> {
    const { plan } = input;

    const run = yield* input.classification.classify(
      plan.evaluations.map(({ id, state, question }) => ({ id, state, question })),
      input.signal,
    );

    const { results, issues } = joinOutcomes(plan, run);

    const usageKnown = run.executions.every((execution) => execution.usage !== undefined && execution.attempts === 1) &&
      (run.executions.length > 0 || plan.evaluations.length === 0 ||
        run.outcomes.every((outcome) => outcome.status === "not_evaluated" && outcome.reason === "input_too_large"));

    function tokenTotal(field: "inputTokens" | "outputTokens"): number | null {
      if (!usageKnown) {
        return null;
      }

      const total = run.executions.reduce((sum, execution) => sum + (execution.usage?.[field] ?? 0), 0);

      return Number.isSafeInteger(total) ? total : null;
    }

    return {
      classification: { provider: input.classification.provider, model: input.classification.model },
      sampling: plan.sampling,
      rules: plan.rules,
      sources: plan.sources,
      coverage: ruleCoverage(plan, results),
      results,
      issues,
      executions: run.executions,
      summary: {
        ...plan.summary,
        eligible: results.length,
        evaluated: results.filter((result) => result.status === "evaluated").length,
        notEvaluated: results.filter((result) => result.status === "not_evaluated").length,
        requests: run.executions.length,
        attempts: run.executions.reduce((sum, execution) => sum + execution.attempts, 0),
        inputTokens: tokenTotal("inputTokens"),
        outputTokens: tokenTotal("outputTokens"),
      },
    };
  },
);

export const analyze = Effect.fn("Source.analyze")(
  function* <R>(
    input: Parameters<typeof planAnalysis>[0] & { classification: Classification<R>; signal?: AbortSignal },
  ) {
    const plan = yield* planAnalysis(input);

    return yield* classifyPlan({ plan, classification: input.classification, signal: input.signal });
  },
);
