import { Cause, Clock, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { runTest } from "./helpers.ts";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createClassification,
  createLiveClassification,
  planClassification,
} from "../src/classification.ts";
import { captureCommand } from "../src/command.ts";
import { decodeClassificationConfig } from "../src/config.ts";
import type {
  ClassificationBatch,
  ClassificationProvider,
  ProviderResponse,
} from "../src/jev.ts";
import { ProviderHttpError, providerPayload } from "../src/jev.ts";
import type { ClassificationTask } from "../src/model.ts";

const config = decodeClassificationConfig({ retries: 0 });

const task = (
  id: string,
  question = "Does code work?",
): ClassificationTask => ({
  id,
  state: { code: ["work();"] },
  question,
});

function recordingProvider(): ClassificationProvider & {
  batches: ClassificationBatch[];
} {
  const batches: ClassificationBatch[] = [];

  return {
    name: "fixture",
    model: "fixture-v1",
    batches,
    classify: (batch: ClassificationBatch) =>
      Effect.sync<ProviderResponse>(() => {
        batches.push(batch);

        return {
          model: "fixture-v1",
          scores: new Map([...batch.questions.keys()].map((id) => [id, 0.42])),
          failures: new Map(),
          usage: { inputTokens: 10, outputTokens: 0 },
        };
      }),
  };
}

describe("classification", () => {
  test(
    "batches multiple questions, deduplicates exact work, and fans answers out",
    runTest(function* () {
      const provider = recordingProvider();

      const run = yield* (yield* createClassification({
        config,
        provider,
      })).classify([task("a"), task("b"), task("c", "Is code async?")]);

      expect(provider.batches).toHaveLength(1);
      expect(provider.batches[0]?.questions.size).toBe(2);
      expect(run.outcomes).toHaveLength(3);
      expect(
        run.outcomes.every(
          (answer) => answer.status === "evaluated" && answer.score === 0.42,
        ),
      ).toBe(true);
      expect(run.executions).toHaveLength(1);
    }),
  );
  test(
    "object key order is canonical but source text and list order remain significant",
    runTest(function* () {
      const tasks: ClassificationTask[] = [
        {
          id: "a",
          state: { code: ["x"], names: ["a", "b"] },
          question: "same",
        },
        {
          id: "b",
          state: { names: ["a", "b"], code: ["x"] },
          question: "same",
        },
        {
          id: "c",
          state: { code: ["x "], names: ["a", "b"] },
          question: "same",
        },
        {
          id: "d",
          state: { code: ["x"], names: ["b", "a"] },
          question: "same",
        },
      ];

      const plan = yield* planClassification(tasks, config);
      expect(plan.batches).toHaveLength(3);
    }),
  );
  test(
    "splits question groups without narrowing evidence",
    runTest(function* () {
      const provider = recordingProvider();

      const limited = decodeClassificationConfig({
        retries: 0,
        maxQuestions: 1,
      });

      const run = yield* (yield* createClassification({
        config: limited,
        provider,
      })).classify([task("a", "first"), task("b", "second")]);

      expect(provider.batches).toHaveLength(2);
      expect(
        provider.batches.every((batch) => batch.state.code?.[0] === "work();"),
      ).toBe(true);
      expect(run.outcomes).toHaveLength(2);
    }),
  );
  test(
    "bounded task mixtures are partitioned exactly once by the real batch planner",
    runTest(function* () {
      for (const maxQuestions of [1, 2, 3]) {
        for (const maxInputBytes of [256, 340, 800]) {
          const tasks = [
            task("same-a"),
            task("same-b"),
            task("different", "One more?"),
            { ...task("oversized"), state: { code: ["é".repeat(1000)] } },
            { ...task("other-state"), state: { code: ["other();"] } },
          ];

          const batchPlan = yield* planClassification(tasks, {
            ...config,
            maxQuestions,
            maxInputBytes,
          });

          const ids = batchPlan.batches.flatMap((batch) =>
            [...batch.questions.values()].flatMap(({ ids }) => ids),
          );

          expect(
            [...ids, ...batchPlan.outcomes.map(({ id }) => id)].sort(),
          ).toEqual(tasks.map(({ id }) => id).sort());
          expect(
            batchPlan.outcomes.every(
              (outcome) =>
                outcome.status === "not_evaluated" &&
                outcome.reason === "input_too_large",
            ),
          ).toBe(true);
          expect(
            batchPlan.batches.every(
              (batch) =>
                batch.questions.size <= maxQuestions &&
                Buffer.byteLength(providerPayload(config.model, batch)) <=
                  maxInputBytes,
            ),
          ).toBe(true);
        }
      }
    }),
  );
  test(
    "wire byte limits include UTF-8, escaping, punctuation and multi-digit question IDs",
    runTest(function* () {
      const tasks = Array.from({ length: 12 }, (_, index) => ({
        id: String(index),
        state: { code: ['é "escaped"'] },
        question: `Question "${index}" 🐈\n`,
      }));

      const { batches } = yield* planClassification(tasks.slice(0, 11), config);
      const first = batches[0];

      if (first === undefined) {
        return yield* Effect.die("Expected an initial batch.");
      }

      const capacity = Buffer.byteLength(providerPayload(config.model, first));

      const plan = yield* planClassification(tasks, {
        ...config,
        maxInputBytes: capacity,
      });

      expect(plan.batches.map((batch) => batch.questions.size)).toEqual([
        11, 1,
      ]);
      expect(plan.outcomes).toEqual([]);
      expect(
        Buffer.byteLength(
          providerPayload(config.model, plan.batches[0] ?? first),
        ),
      ).toBe(capacity);

      const smaller = yield* planClassification(tasks, {
        ...config,
        maxInputBytes: capacity - 1,
      });

      expect(smaller.batches.map((batch) => batch.questions.size)).toEqual([
        10, 2,
      ]);
    }),
  );
  test(
    "oversized evidence is explicit, never truncated or sent",
    runTest(function* () {
      const provider = recordingProvider();

      const run = yield* (yield* createClassification({
        config: decodeClassificationConfig({ maxInputBytes: 256, retries: 0 }),
        provider,
      })).classify([
        {
          id: "big",
          state: { code: ["x".repeat(1000)] },
          question: "Does it work?",
        },
      ]);

      expect(provider.batches).toEqual([]);
      expect(run.outcomes).toEqual([
        {
          id: "big",
          status: "not_evaluated",
          reason: "input_too_large",
          message: "Complete evidence and question exceed maxInputBytes.",
        },
      ]);
    }),
  );
  test(
    "preserves every failure row for one very large oversized group",
    runTest(function* () {
      const provider = recordingProvider();

      const classifier = yield* createClassification({
        config: { ...config, maxInputBytes: 256 },
        provider,
      });

      const state = { code: ["x".repeat(256)] };
      const length = 800_000;

      const tasks = Array.from({ length }, (_, index) => ({
        id: String(index),
        state,
        question: "Does it work?",
      }));

      const result = yield* classifier.classify(tasks);

      expect(provider.batches).toHaveLength(0);
      expect(result.executions).toHaveLength(0);
      expect(result.outcomes).toHaveLength(length);
      expect(result.outcomes[0]).toMatchObject({
        id: "0",
        reason: "input_too_large",
      });
      expect(result.outcomes.at(-1)).toMatchObject({
        id: String(length - 1),
        reason: "input_too_large",
      });
    }),
  );
  test(
    "SIGTERM can interrupt large batch planning before provider calls",
    runTest(function* () {
      const script = [
        'import { Effect } from "effect";',
        'import { createClassification } from "./src/classification.ts";',
        'import { decodeClassificationConfig } from "./src/config.ts";',
        'import { runMain } from "./src/runtime.ts";',
        'const state = { code: ["work();"] };',
        "let announced = false;",
        'Object.defineProperty(state, "toJSON", { value() {',
        '  if (!announced) { announced = true; process.kill(process.pid, "SIGTERM"); }',
        "  return { code: state.code };",
        "} });",
        "const tasks = Array.from({ length: 14_000 }, (_, i) => ({ id: String(i), state, question: `q${i}` }));",
        "const config = decodeClassificationConfig({ maxQuestions: 14_000, maxInputBytes: 1_000_000 });",
        'const provider = { name: "local", model: "local", classify: () => Effect.die("unexpected provider call") };',
        "runMain(createClassification({ config, provider }).pipe(",
        "  Effect.flatMap((classifier) => classifier.classify(tasks)),",
        '  Effect.tap(() => Effect.sync(() => console.log("completed"))),',
        "  Effect.scoped,",
        "));",
      ].join("\n");

      const result = yield* captureCommand({
        command: process.execPath,
        cwd: join(import.meta.dir, ".."),
        args: ["--env-file=/dev/null", "--eval", script],
      }).pipe(Effect.timeout("3 seconds"));

      expect(result).toEqual({ code: 143, stdout: "", stderr: "" });
    }),
  );
  test(
    "retains valid answers when another question is missing",
    runTest(function* () {
      const provider: ClassificationProvider = {
        name: "partial",
        model: "test",
        classify: () =>
          Effect.sync(() => {
            return {
              model: "test",
              scores: new Map([["q0", 0.8]]),
              failures: new Map(),
            };
          }),
      };

      const run = yield* (yield* createClassification({
        config,
        provider,
      })).classify([task("a", "first"), task("b", "second")]);

      expect(run.outcomes[0]).toMatchObject({
        status: "evaluated",
        score: 0.8,
      });
      expect(run.outcomes[1]).toMatchObject({
        status: "not_evaluated",
        reason: "request_failed",
      });
    }),
  );
  test(
    "bounds concurrency",
    runTest(function* () {
      let active = 0;
      let peak = 0;

      const provider: ClassificationProvider = {
        name: "fixture",
        model: "fixture",
        classify: Effect.fnUntraced(function* (
          batch: ClassificationBatch,
        ): Effect.fn.Return<ProviderResponse, ProviderHttpError> {
          active++;
          peak = Math.max(peak, active);
          yield* Effect.sleep("40 millis");
          active--;

          return {
            model: "fixture",
            scores: new Map([...batch.questions.keys()].map((id) => [id, 0.5])),
            failures: new Map(),
          };
        }),
      };

      yield* (yield* createClassification({
        config: decodeClassificationConfig({ concurrency: 2, retries: 0 }),
        provider,
      })).classify(
        Array.from({ length: 5 }, (_, index) => ({
          id: String(index),
          state: { code: [String(index)] },
          question: "same",
        })),
      );
      expect(peak).toBeLessThanOrEqual(2);
    }),
  );
  test(
    "paces starts and honors Retry-After without giving a batch another retry",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const starts: { key: string | undefined; at: number }[] = [];

        const provider: ClassificationProvider = {
          name: "fixture",
          model: "fixture",
          classify: Effect.fnUntraced(function* (
            batch: ClassificationBatch,
          ): Effect.fn.Return<ProviderResponse, ProviderHttpError> {
            const key = batch.state.code?.[0];
            starts.push({ key, at: yield* Clock.currentTimeMillis });

            if (key === "retry") {
              return yield* new ProviderHttpError({
                status: 429,
                retryAfterMs: 1500,
              });
            }

            return {
              model: "fixture",
              scores: new Map([["q0", 0.5]]),
              failures: new Map(),
            };
          }),
        };

        const classification = yield* createClassification({
          config: { ...config, retries: 1, requestsPerSecond: 4 },
          provider,
        });

        const fiber = yield* Effect.forkChild(
          classification.classify([
            { ...task("a"), state: { code: ["retry"] } },
            task("b"),
          ]),
        );

        yield* TestClock.adjust("4 seconds");
        const run = yield* Fiber.join(fiber);
        expect(starts).toEqual([
          { key: "retry", at: 0 },
          { key: "work();", at: 250 },
          { key: "retry", at: 1500 },
        ]);
        expect(
          run.executions.map((entry) => [entry.attempts, entry.status]),
        ).toEqual([
          [2, "failed"],
          [1, "succeeded"],
        ]);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );
  test(
    "a successful retry preserves the recovered native score",
    runTest(function* () {
      yield* Effect.gen(function* () {
        let calls = 0;

        const provider: ClassificationProvider = {
          name: "fixture",
          model: "fixture",
          classify: Effect.fnUntraced(function* (): Effect.fn.Return<
            ProviderResponse,
            ProviderHttpError
          > {
            if (++calls === 1) {
              return yield* new ProviderHttpError({
                status: 429,
                retryAfterMs: 0,
              });
            }

            return {
              model: "fixture",
              scores: new Map([["q0", 0.5]]),
              failures: new Map(),
            };
          }),
        };

        const classification = yield* createClassification({
          config: { ...config, retries: 1 },
          provider,
        });

        const fiber = yield* Effect.forkChild(
          classification.classify([task("a")]),
        );

        yield* TestClock.adjust("2 seconds");
        const result = yield* Fiber.join(fiber);
        expect(result.executions[0]).toMatchObject({
          attempts: 2,
          status: "succeeded",
        });
        expect(result.outcomes[0]).toMatchObject({
          status: "evaluated",
          score: 0.5,
        });
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );
  test(
    "reusing a classifier shares its request pacing across runs",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const times: number[] = [];

        const provider: ClassificationProvider = {
          name: "fixture",
          model: "fixture",
          classify: Effect.fnUntraced(function* () {
            times.push(yield* Clock.currentTimeMillis);

            return {
              model: "fixture",
              scores: new Map([["q0", 0.5]]),
              failures: new Map(),
            };
          }),
        };

        const classification = yield* createClassification({
          config: { ...config, requestsPerSecond: 1 },
          provider,
        });

        const fiber = yield* Effect.forkChild(
          classification
            .classify([task("a")])
            .pipe(Effect.andThen(classification.classify([task("b")]))),
        );

        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(fiber);
        expect(times).toEqual([0, 1000]);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );
  test(
    "interruption stops pacing and retry waits before either sends again",
    runTest(function* () {
      yield* Effect.gen(function* () {
        const first = yield* Deferred.make<void>();
        let calls = 0;

        const provider: ClassificationProvider = {
          name: "fixture",
          model: "fixture",
          classify: Effect.fnUntraced(function* () {
            calls++;
            yield* Deferred.succeed(first, undefined);

            return yield* new ProviderHttpError({
              status: 429,
              retryAfterMs: 5000,
            });
          }),
        };

        const classification = yield* createClassification({
          config: { ...config, retries: 2, requestsPerSecond: 1 },
          provider,
        });

        const fiber = yield* Effect.forkChild(
          classification.classify([
            task("a"),
            { ...task("b"), state: { code: ["second"] } },
          ]),
        );

        yield* Deferred.await(first);
        yield* TestClock.adjust("500 millis");
        yield* Fiber.interrupt(fiber);
        yield* TestClock.adjust("10 seconds");
        expect(calls).toBe(1);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );
  test(
    "provider defects stay defects rather than scores or retryable failures",
    runTest(function* () {
      let calls = 0;

      const provider: ClassificationProvider = {
        name: "fixture",
        model: "fixture",
        classify: Effect.fnUntraced(function* () {
          calls++;

          return yield* Effect.die(new Error("provider bug"));
        }),
      };

      const classification = yield* createClassification({
        config: { ...config, retries: 2 },
        provider,
      });

      const exit = yield* Effect.exit(classification.classify([task("a")]));
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect(calls).toBe(1);
    }),
  );
  test(
    "does not retry non-retryable HTTP errors",
    runTest(function* () {
      let calls = 0;

      const provider: ClassificationProvider = {
        name: "fixture",
        model: "fixture",
        classify: Effect.fnUntraced(function* () {
          calls++;

          return yield* new ProviderHttpError({ status: 401, retryAfterMs: 0 });
        }),
      };

      const run = yield* (yield* createClassification({
        config: decodeClassificationConfig({ retries: 2 }),
        provider,
      })).classify([task("denied")]);

      expect(calls).toBe(1);
      expect(run.outcomes[0]).toMatchObject({
        status: "not_evaluated",
        reason: "request_failed",
      });
    }),
  );
  test(
    "oversized work needs no credential and provider size rejection is explicit",
    runTest(function* () {
      const limited = decodeClassificationConfig({
        maxInputBytes: 256,
        apiKeyEnv: "MUSHY_LINT_TEST_UNUSED_KEY",
        retries: 0,
      });

      const local = yield* (yield* createLiveClassification({
        config: limited,
      })).classify([
        {
          id: "huge",
          state: { code: ["x".repeat(1000)] },
          question: "check",
        },
      ]);

      expect(local.outcomes[0]).toMatchObject({ reason: "input_too_large" });

      const provider: ClassificationProvider = {
        name: "test",
        model: "test",
        classify: Effect.fnUntraced(function* () {
          return yield* new ProviderHttpError({ status: 413, retryAfterMs: 0 });
        }),
      };

      const remote = yield* (yield* createClassification({
        config,
        provider,
      })).classify([task("remote")]);

      expect(remote.outcomes[0]).toMatchObject({
        status: "not_evaluated",
        reason: "input_too_large",
      });
    }),
  );
  test(
    "an already aborted caller receives unscored outcomes without an attempt",
    runTest(function* () {
      const provider = recordingProvider();
      const classification = yield* createClassification({ config, provider });

      const run = yield* classification.classify(
        [task("cancelled")],
        AbortSignal.abort(),
      );

      expect(provider.batches).toEqual([]);
      expect(run.executions).toEqual([]);
      expect(run.outcomes[0]).toMatchObject({
        status: "not_evaluated",
        reason: "request_failed",
      });
    }),
  );
  test(
    "cooperative abort retains completed outcomes and marks all remaining work unscored",
    runTest(function* () {
      const started = yield* Deferred.make<void>();
      const controller = new AbortController();
      let calls = 0;

      const provider: ClassificationProvider = {
        name: "fixture",
        model: "fixture",
        classify: Effect.fnUntraced(function* () {
          if (++calls === 1) {
            return {
              model: "fixture",
              scores: new Map([["q0", 0.42]]),
              failures: new Map(),
            };
          }

          yield* Deferred.succeed(started, undefined);

          return yield* Effect.never;
        }),
      };

      const classification = yield* createClassification({
        config: { ...config, concurrency: 1 },
        provider,
      });

      const fiber = yield* Effect.forkChild(
        classification.classify(
          [
            task("a"),
            { ...task("b"), state: { code: ["2"] } },
            {
              ...task("c"),
              state: { code: ["3"] },
            },
          ],
          controller.signal,
        ),
      );

      yield* Deferred.await(started);
      yield* Effect.sync(() => controller.abort());
      const run = yield* Fiber.join(fiber);
      expect(run.outcomes).toMatchObject([
        { id: "a", status: "evaluated", score: 0.42 },
        { id: "b", status: "not_evaluated", reason: "request_failed" },
        { id: "c", status: "not_evaluated", reason: "request_failed" },
      ]);
      expect(run.executions).toHaveLength(2);
      expect(calls).toBe(2);
    }),
  );
  test(
    "interruption releases an in-flight request and sends no queued requests",
    runTest(function* () {
      const started = yield* Deferred.make<void>();
      let calls = 0;
      let released = false;

      const provider: ClassificationProvider = {
        name: "fixture",
        model: "fixture",
        classify: Effect.fnUntraced(function* () {
          calls++;
          yield* Deferred.succeed(started, undefined);

          return yield* Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                released = true;
              }),
            ),
          );
        }),
      };

      const classification = yield* createClassification({
        config: { ...config, concurrency: 1 },
        provider,
      });

      const fiber = yield* Effect.forkChild(
        classification.classify([
          task("a"),
          { ...task("b"), state: { code: ["second"] } },
        ]),
      );

      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(
        true,
      );
      expect(calls).toBe(1);
      expect(released).toBe(true);
    }),
  );
});
