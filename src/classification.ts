import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Layer,
  Ref,
  Result,
  Schedule,
  Schema,
} from "effect";
import { RateLimiter } from "effect/persistence";
import { batchPlacement } from "./batch-placement.ts";
import type { ClassificationConfig } from "./config.ts";
import {
  classificationCredential,
  type CredentialError,
} from "./credentials.ts";
import {
  type ClassificationBatch,
  type ClassificationProvider,
  createHttpProvider,
  type ProviderError,
  ProviderHttpError,
  providerPayload,
  providerQuestionBytes,
  ProviderTransportError,
} from "./jev.ts";
import type {
  ClassificationExecution,
  ClassificationOutcome,
  ClassificationRun,
  ClassificationTask,
  EvidenceState,
} from "./model.ts";

import { Probability } from "./model.ts";
import { retryDelay } from "./retry-delay.ts";

function stateKey(state: EvidenceState): string {
  return JSON.stringify(
    Object.entries(state).sort(([a], [b]) => {
      if (a === b) {
        return 0;
      }

      return a < b ? -1 : 1;
    }),
  );
}

function failed(
  ids: string[],
  reason: "input_too_large" | "request_failed",
  message: string,
): ClassificationOutcome[] {
  return ids.map((id) => ({ id, status: "not_evaluated", reason, message }));
}

/** Group and size provider batches without blocking interruption on large plans. */
export const planClassification = Effect.fn("Classification.plan")(function* (
  tasks: readonly ClassificationTask[],
  config: ClassificationConfig,
) {
  const states = new Map<string, ClassificationBatch>();
  let steps = 0;
  const shouldYield = () => ++steps % 128 === 0;

  for (const task of tasks) {
    if (shouldYield()) {
      yield* Effect.yieldNow;
    }

    const key = stateKey(task.state);
    let group = states.get(key);

    if (!group) {
      group = { state: task.state, questions: new Map() };
      states.set(key, group);
    }

    const question = group.questions.get(task.question);

    if (question) {
      question.ids.push(task.id);
    } else {
      group.questions.set(task.question, {
        question: task.question,
        ids: [task.id],
      });
    }
  }

  const batches: ClassificationBatch[] = [];
  const outcomes: ClassificationOutcome[] = [];

  for (const group of states.values()) {
    let batch: ClassificationBatch = {
      state: group.state,
      questions: new Map(),
    };

    const emptyBytes = Buffer.byteLength(providerPayload(config.model, batch));
    let batchBytes = emptyBytes;

    for (const item of group.questions.values()) {
      if (shouldYield()) {
        yield* Effect.yieldNow;
      }

      const placement = batchPlacement(
        batch.questions.size,
        batchBytes,
        emptyBytes,
        providerQuestionBytes(item.question),
        config.maxQuestions,
        config.maxInputBytes,
      );

      if (placement.kind === "oversized") {
        for (const id of item.ids) {
          if (shouldYield()) {
            yield* Effect.yieldNow;
          }

          outcomes.push({
            id,
            status: "not_evaluated",
            reason: "input_too_large",
            message: "Complete evidence and question exceed maxInputBytes.",
          });
        }

        continue;
      }

      if (placement.kind === "split") {
        batches.push(batch);
        batch = { state: group.state, questions: new Map() };
      }

      batchBytes = placement.bytes;
      batch.questions.set(placement.id, item);
    }

    if (batch.questions.size > 0) {
      batches.push(batch);
    }
  }

  return { batches, outcomes };
});

const validScore = Schema.is(Probability);

type AttemptError = ProviderError | Cause.TimeoutError;

function retryable(error: AttemptError): boolean {
  if (error instanceof ProviderHttpError) {
    return [408, 429, 500, 502, 503, 524, 529].includes(error.status);
  }

  return error instanceof ProviderTransportError || Cause.isTimeoutError(error);
}

function retrySchedule(retries: number) {
  return Schedule.recurs(retries).pipe(
    Schedule.addDelay(
      ({ input, attempt }: Schedule.Metadata<number, AttemptError>) =>
        Effect.succeed(
          Duration.millis(
            retryDelay(
              attempt,
              input instanceof ProviderHttpError ? input.retryAfterMs : 0,
            ),
          ),
        ),
    ),
  );
}

class ClassificationCancelled extends Schema.TaggedError<ClassificationCancelled>()(
  "ClassificationCancelled",
  { message: Schema.String },
) {}

const classificationCancellation = Effect.fnUntraced(function* (
  signal: AbortSignal,
) {
  const cancelled = new ClassificationCancelled({
    message: "Classification cancelled.",
  });

  const latch = yield* Deferred.make<void>();

  const watch = Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);

    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

  yield* Effect.forkScoped(
    watch.pipe(Effect.andThen(Deferred.succeed(latch, undefined))),
    { startImmediately: true },
  );

  return <A, E, R>(
    work: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ClassificationCancelled, R> =>
    Effect.suspend(() =>
      signal.aborted
        ? Effect.fail(cancelled)
        : Effect.raceFirst(
            work,
            Deferred.await(latch).pipe(Effect.andThen(Effect.fail(cancelled))),
          ),
    );
});

type CancelClassification = Effect.Success<
  ReturnType<typeof classificationCancellation>
>;

const classifyBatch = Effect.fn("Classification.batch")(function* (input: {
  batch: ClassificationBatch;
  index: number;
  config: ClassificationConfig;
  provider: ClassificationProvider;
  permit: Effect.Effect<void>;
  withCancellation?: CancelClassification;
}) {
  const { batch, index, config, provider, permit, withCancellation } = input;
  const id = `execution-${index}`;
  const attempts = yield* Ref.make(0);

  const attempt = Effect.gen(function* () {
    yield* permit;
    yield* Ref.update(attempts, (n) => n + 1);

    return yield* provider
      .classify(batch)
      .pipe(Effect.timeout(Duration.millis(config.timeoutMs)));
  });

  const retried = attempt.pipe(
    Effect.retry({ schedule: retrySchedule(config.retries), while: retryable }),
  );

  const result = yield* Effect.result(
    withCancellation ? withCancellation(retried) : retried,
  );

  const execution = {
    id,
    provider: provider.name,
    requestedModel: provider.model,
    attempts: yield* Ref.get(attempts),
  };

  if (Result.isFailure(result)) {
    const failure = result.failure;

    const ids = [...batch.questions.values()].flatMap(
      (question) => question.ids,
    );

    const reason =
      failure instanceof ProviderHttpError && failure.status === 413
        ? "input_too_large"
        : "request_failed";

    return {
      outcomes: failed(ids, reason, failure.message),
      execution: {
        ...execution,
        status: "failed",
      } satisfies ClassificationExecution,
    };
  }

  const response = result.success;

  const outcomes = [...batch.questions].flatMap(
    ([questionId, question]): ClassificationOutcome[] => {
      const score = response.scores.get(questionId);

      return validScore(score)
        ? question.ids.map((evaluationId) => ({
            id: evaluationId,
            status: "evaluated",
            score,
            executionId: id,
          }))
        : failed(
            question.ids,
            "request_failed",
            response.failures.get(questionId) ??
              "Missing or invalid classification score.",
          );
    },
  );

  return {
    outcomes,
    execution: {
      ...execution,
      status: "succeeded",
      returnedModel: response.model,
      requestId: response.requestId,
      usage: response.usage,
    } satisfies ClassificationExecution,
  };
});

const resolveProvider = Effect.fn("Classification.provider")(function* (input: {
  config: ClassificationConfig;
  credentialFile?: string;
}) {
  const apiKey = yield* classificationCredential({
    config: input.config,
    file: input.credentialFile,
  });

  return yield* createHttpProvider({ config: input.config, apiKey });
});

const pacing = RateLimiter.layer.pipe(
  Layer.provide(RateLimiter.layerStoreMemory),
);

const makeClassification = Effect.fn("Classification.make")(function* <R>(
  config: ClassificationConfig,
  provider: Effect.Effect<ClassificationProvider, CredentialError, R>,
) {
  const limiter = Context.get(
    yield* Layer.build(pacing),
    RateLimiter.RateLimiter,
  );

  // One token per window spaces starts without serializing in-flight requests.
  const permit = RateLimiter.sleep(limiter, {
    key: "classify",
    limit: 1,
    window: Duration.millis(1000 / config.requestsPerSecond),
  }).pipe(Effect.orDie, Effect.asVoid);

  const classify = Effect.fn("Classification.run")(function* (
    tasks: readonly ClassificationTask[],
    signal?: AbortSignal,
  ) {
    const planned = yield* planClassification(tasks, config);

    if (planned.batches.length === 0) {
      return {
        outcomes: planned.outcomes,
        executions: [],
      } satisfies ClassificationRun;
    }

    const withCancellation = signal
      ? yield* classificationCancellation(signal)
      : undefined;

    const selected = yield* Effect.result(
      withCancellation ? withCancellation(provider) : provider,
    );

    if (Result.isFailure(selected)) {
      const ids = planned.batches.flatMap((batch) =>
        [...batch.questions.values()].flatMap((question) => question.ids),
      );

      return {
        outcomes: [
          ...planned.outcomes,
          ...failed(ids, "request_failed", selected.failure.message),
        ],
        executions: [],
      } satisfies ClassificationRun;
    }

    const batches = yield* Effect.forEach(
      planned.batches,
      (batch, index) =>
        classifyBatch({
          batch,
          index,
          config,
          provider: selected.success,
          permit,
          withCancellation,
        }),
      { concurrency: config.concurrency },
    );

    return {
      outcomes: [
        ...planned.outcomes,
        ...batches.flatMap((batch) => batch.outcomes),
      ],
      executions: batches
        .flatMap(({ execution }) => (execution.attempts > 0 ? [execution] : []))
        .sort((a, b) => a.id.localeCompare(b.id)),
    } satisfies ClassificationRun;
  }, Effect.scoped);

  return { model: config.model, classify };
});

export const createClassification = Effect.fnUntraced(function* (input: {
  config: ClassificationConfig;
  provider: ClassificationProvider;
}) {
  const classification = yield* makeClassification(
    { ...input.config, model: input.provider.model },
    Effect.succeed(input.provider),
  );

  return { ...classification, provider: input.provider.name };
});

export const createLiveClassification = Effect.fnUntraced(function* (input: {
  config: ClassificationConfig;
  credentialFile?: string;
}) {
  const classification = yield* makeClassification(
    input.config,
    resolveProvider(input),
  );

  return { ...classification, provider: input.config.provider };
});
