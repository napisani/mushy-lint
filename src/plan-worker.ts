import { BunWorker } from "@effect/platform-bun";
import { Deferred, Duration, Effect, Schema } from "effect";
import { Worker } from "effect/workers";
import type { planSample } from "./check.ts";
import type { AnalysisPlan } from "./model.ts";

/** Internal structured-clone inputs; both ends use the CLI's validated planner contract. */
export type PlanRequest = Parameters<typeof planSample>[0];

type PlanOutcome = { plan: AnalysisPlan } | { error: string };

/** Acceptance and evidence only; live trees, queries, and Effect errors stay in the worker. */
export type PlanReply = { started: true } | PlanOutcome;

class PlanWorkerError extends Schema.TaggedError<PlanWorkerError>()(
  "PlanWorkerError",
  { message: Schema.String },
) {}

/** Run CPU-bound syntax planning off the thread that handles CLI signals. */
export const planInWorker = Effect.fn("Source.worker")(
  function* (input: PlanRequest) {
    const platform = yield* Worker.WorkerPlatform;
    const worker = yield* platform.spawn<PlanReply, PlanRequest>(0);
    const started = yield* Deferred.make<void>();
    const reply = yield* Deferred.make<PlanOutcome>();

    const start = worker.send(input).pipe(
      Effect.mapError(
        () =>
          new PlanWorkerError({
            message: "Unable to send work to the source planner.",
          }),
      ),
      Effect.andThen(Deferred.await(started)),
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () =>
          Effect.fail(
            new PlanWorkerError({
              message: "Source planner did not accept work.",
            }),
          ),
      }),
    );

    const result = yield* Effect.raceFirst(
      worker
        .run((message) =>
          "started" in message
            ? Deferred.succeed(started, undefined)
            : Deferred.succeed(reply, message),
        )
        .pipe(
          Effect.mapError(
            () =>
              new PlanWorkerError({
                message: "Unable to run the source planner.",
              }),
          ),
        ),
      start.pipe(Effect.andThen(Deferred.await(reply))),
    );

    return "plan" in result
      ? result.plan
      : yield* new PlanWorkerError({ message: result.error });
  },
  Effect.provideService(Worker.CloseTimeout, Duration.millis(250)),
);

/** Spawn the same planner entry from source or Bun's embedded filesystem. */
export const planWorkerLayer = BunWorker.layer(
  () =>
    new globalThis.Worker(new URL("./plan-worker-entry.ts", import.meta.url)),
);
