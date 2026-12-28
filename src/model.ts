import { type Effect, Schema } from "effect";
import { Review, Target } from "./config.ts";

export const EvidenceState = Schema.Record(
  Schema.String,
  Schema.Array(Schema.String),
);

export type EvidenceState = typeof EvidenceState.Type;

export const Probability = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);

const SourceLocation = Schema.Struct({
  file: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  startColumn: Schema.Int,
  endColumn: Schema.Int,
  startIndex: Schema.Int,
  endIndex: Schema.Int,
});

export type SourceLocation = typeof SourceLocation.Type;

const Failure = Schema.Struct({
  reason: Schema.Literals([
    "parse_error",
    "input_too_large",
    "context_unavailable",
    "extraction_failed",
    "request_failed",
  ]),
  message: Schema.String,
});

export type Failure = typeof Failure.Type;

const Evaluation = Schema.Struct({
  id: Schema.String,
  section: Schema.String,
  rule: Schema.String,
  target: Schema.String,
  location: SourceLocation,
  root: Schema.NullOr(SourceLocation),
  state: EvidenceState,
  question: Schema.String,
});

export type Evaluation = typeof Evaluation.Type;

const Scored = Schema.Struct({
  status: Schema.Literal("evaluated"),
  score: Probability,
  executionId: Schema.String,
});

const NotEvaluated = Failure.mapFields((fields) => ({
  ...fields,
  status: Schema.Literal("not_evaluated"),
}));

const EvaluationResult = Schema.Union([
  Evaluation.mapFields((fields) => ({ ...fields, ...Scored.fields })),
  Evaluation.mapFields((fields) => ({ ...fields, ...NotEvaluated.fields })),
]);

export type EvaluationResult = typeof EvaluationResult.Type;

const Issue = Failure.mapFields((fields) => ({
  ...fields,
  file: Schema.optionalKey(Schema.String),
  section: Schema.optionalKey(Schema.String),
}));

const Patterns = Schema.Array(Schema.String);

const RuleRecord = Schema.Struct({
  section: Schema.String,
  rule: Schema.String,
  language: Schema.Literal("typescript"),
  score: Schema.String,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("comment"), name: Schema.String }),
    Target.mapFields((fields) => ({
      kind: Schema.Literal("query"),
      name: Schema.String,
      ...fields,
      language: Schema.optionalKey(Schema.Literal("typescript")),
    })),
  ]),
  includeIf: Schema.optional(
    Schema.Struct({ name: Schema.String, query: Schema.String }),
  ),
  context: Patterns,
  review: Schema.toType(Review),
  files: Schema.Struct({
    section: Schema.Struct({ include: Patterns, exclude: Patterns }),
    ruleExcludes: Patterns,
  }),
});

export type RuleRecord = typeof RuleRecord.Type;

const Exclusion = Schema.Struct({
  section: Schema.String,
  rule: Schema.String,
  count: Schema.mutableKey(Schema.Int),
});

const SourceRecord = Schema.Struct({
  file: Schema.String,
  sha256: Schema.mutableKey(
    Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  ),
  bytes: Schema.mutableKey(Schema.NullOr(Schema.Int)),
  targets: Schema.mutableKey(Schema.Int),
  exclusions: Schema.mutable(Schema.Array(Exclusion)),
});

export type SourceRecord = typeof SourceRecord.Type;

export const RuleCoverage = Schema.Struct({
  section: Schema.String,
  rule: Schema.String,
  eligible: Schema.Int,
  evaluated: Schema.Int,
  notEvaluated: Schema.Int,
  excluded: Schema.Int,
});

export type RuleCoverage = typeof RuleCoverage.Type;

export const Sampling = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("all"),
    candidates: Schema.Int,
    files: Patterns,
  }),
  Schema.Struct({
    mode: Schema.Literals(["random", "rule-stratified"]),
    seed: Schema.String,
    requested: Schema.Int,
    candidates: Schema.Int,
    files: Patterns,
  }),
]);

export type Sampling = typeof Sampling.Type;

const ClassificationIdentity = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
});

const Summary = Schema.Struct({
  files: Schema.mutableKey(Schema.Int),
  targets: Schema.mutableKey(Schema.Int),
  excluded: Schema.mutableKey(Schema.Int),
});

const AnalysisPlan = Schema.Struct({
  classification: ClassificationIdentity,
  sampling: Schema.mutableKey(Sampling),
  rules: Schema.Array(RuleRecord),
  sources: Schema.mutable(Schema.Array(SourceRecord)),
  evaluations: Schema.mutable(Schema.Array(Evaluation)),
  results: Schema.mutable(Schema.Array(EvaluationResult)),
  issues: Schema.mutable(Schema.Array(Issue)),
  summary: Summary,
});

export type AnalysisPlan = typeof AnalysisPlan.Type;

export const PlanWithCoverage = AnalysisPlan.mapFields((fields) => ({
  ...fields,
  coverage: Schema.Array(RuleCoverage),
}));

const TaskId = { id: Schema.String };

const ClassificationTask = Schema.Struct({
  ...TaskId,
  state: EvidenceState,
  question: Schema.String,
});

export type ClassificationTask = typeof ClassificationTask.Type;

const ClassificationOutcome = Schema.Union([
  Scored.mapFields((fields) => ({ ...TaskId, ...fields })),
  NotEvaluated.mapFields((fields) => ({ ...TaskId, ...fields })),
]);

export type ClassificationOutcome = typeof ClassificationOutcome.Type;

const ClassificationExecution = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  requestedModel: Schema.String,
  returnedModel: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  usage: Schema.optional(
    Schema.Struct({
      inputTokens: Schema.Int,
      outputTokens: Schema.Int,
      cost: Schema.optional(Schema.Finite),
    }),
  ),
  attempts: Schema.Int,
  status: Schema.Literals(["succeeded", "failed"]),
});

export type ClassificationExecution = typeof ClassificationExecution.Type;

const ClassificationRun = Schema.Struct({
  outcomes: Schema.Array(ClassificationOutcome),
  executions: Schema.Array(ClassificationExecution),
});

export type ClassificationRun = typeof ClassificationRun.Type;

export interface Classification<R = never> {
  readonly provider: string;
  readonly model: string;
  classify(
    tasks: readonly ClassificationTask[],
    signal?: AbortSignal,
  ): Effect.Effect<ClassificationRun, never, R>;
}

export const AnalysisReport = Schema.Struct({
  classification: ClassificationIdentity,
  sampling: Sampling,
  rules: Schema.Array(RuleRecord),
  sources: Schema.Array(SourceRecord),
  coverage: Schema.Array(RuleCoverage),
  results: Schema.Array(EvaluationResult),
  issues: Schema.Array(Issue),
  executions: Schema.Array(ClassificationExecution),
  summary: Summary.mapFields((fields) => ({
    ...fields,
    eligible: Schema.Int,
    evaluated: Schema.Int,
    notEvaluated: Schema.Int,
    requests: Schema.Int,
    attempts: Schema.Int,
    inputTokens: Schema.NullOr(Schema.Int),
    outputTokens: Schema.NullOr(Schema.Int),
  })),
});

export type AnalysisReport = typeof AnalysisReport.Type;
