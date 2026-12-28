import { BunServices, BunWorkerRunner } from "@effect/platform-bun";
import { Cause, Effect, Exit, Option } from "effect";
import { WorkerRunner } from "effect/workers";
import { planSample } from "./check.ts";
import type { PlanReply, PlanRequest } from "./plan-worker.ts";

const serve = Effect.gen(function* () {
  const platform = yield* WorkerRunner.WorkerRunnerPlatform;
  const runner = yield* platform.start<PlanReply, PlanRequest>();

  yield* runner.run((port, request) =>
    runner.send(port, { started: true }).pipe(
      Effect.andThen(planSample(request)),
      Effect.map((plan): PlanReply => ({ plan })),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }

        const failure = Cause.findErrorOption(cause);

        return Effect.succeed<PlanReply>({
          error: Option.isSome(failure)
            ? failure.value.message
            : "Internal source planner failure.",
        });
      }),
      Effect.flatMap((reply) => runner.send(port, reply)),
    ),
  );
});

// Bun 1.3 does not dispatch worker messages while entry-module evaluation awaits.
Effect.runFork(
  serve.pipe(Effect.provide([BunServices.layer, BunWorkerRunner.layer])),
).addObserver((exit) => {
  if (Exit.isSuccess(exit)) {
    process.exit(0);
  }

  queueMicrotask(() => {
    throw new Error("Source planner worker failed.");
  });
});
