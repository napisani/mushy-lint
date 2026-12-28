import { describe, expect, test } from "bun:test";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Redacted,
  Stdio,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { dirname, join } from "node:path";
import { runCli } from "../src/cli.ts";
import { runCommand } from "../src/command.ts";
import { AnalysisReport } from "../src/model.ts";
import { createClassification } from "../src/classification.ts";
import { decodeClassificationConfig } from "../src/config.ts";
import {
  createHttpProvider,
  ProviderRequest,
  ProviderTransportError,
} from "../src/jev.ts";
import {
  CONFIG,
  decodeJson,
  exists,
  readJson,
  readText,
  runTest,
  writeText,
} from "./helpers.ts";

type Mode =
  | "normal"
  | "partial"
  | "invalid"
  | "unknown"
  | "bad-envelope"
  | "bad-usage"
  | "bad-json"
  | "open-body"
  | "slow"
  | "redirect"
  | "pending"
  | "refused";

const decodeRequest = decodeJson(ProviderRequest);

const localProvider = Effect.fnUntraced(function* (mode: Mode = "normal") {
  const received = yield* Deferred.make<void>();
  const headers = yield* Deferred.make<void>();
  const bodyCancelled = yield* Deferred.make<void>();
  const hits: string[] = [];

  const requests: {
    url: string;
    authorization: string | null;
    body: string;
    traceParent: string | null;
  }[] = [];

  const runCallback = Effect.runPromiseWith(yield* Effect.context());

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) =>
          runCallback(
            Effect.gen(function* () {
              const path = new URL(request.url).pathname;
              hits.push(path);

              if (path === "/other") {
                return Response.json({ answers: {} });
              }

              if (mode === "redirect") {
                return new Response(null, {
                  status: 307,
                  headers: { location: "/other" },
                });
              }

              const body = yield* Effect.promise(() => request.text()).pipe(
                Effect.flatMap(decodeRequest),
              );

              yield* Deferred.succeed(received, undefined);

              if (mode === "pending") {
                return yield* Effect.never;
              }

              if (mode === "open-body") {
                return new Response(
                  new ReadableStream<Uint8Array>({
                    start: (controller) =>
                      controller.enqueue(new TextEncoder().encode("{")),
                    cancel: () =>
                      runCallback(
                        Deferred.succeed(bodyCancelled, undefined).pipe(
                          Effect.asVoid,
                        ),
                      ),
                  }),
                );
              }

              if (mode === "slow") {
                yield* Effect.sleep("30 millis");
              }

              if (mode === "bad-envelope") {
                return Response.json({ answers: {} });
              }

              if (mode === "bad-json") {
                return new Response("{synthetic-private-value");
              }

              const answers = new Map(
                Object.keys(body.questions).map((id) => [
                  id,
                  { type: "noul", noul: 0.73 },
                ]),
              );

              if (mode === "partial") {
                answers.delete("q1");
              }

              if (mode === "invalid") {
                answers.set("q1", { type: "noul", noul: 2 });
              }

              if (mode === "unknown") {
                answers.set("wrong", { type: "noul", noul: 0.5 });
              }

              return Response.json({
                model: "typesafe/jev-1.13-pinned",
                id: "remote-request",
                answers: Object.fromEntries(answers),
                usage:
                  mode === "bad-usage"
                    ? {
                        input_tokens: 123,
                        unexpected: "synthetic-private-value",
                      }
                    : { input_tokens: 123, output_tokens: 0, cost: 0.001 },
              });
            }),
            { signal: request.signal },
          ),
      }),
    ),
    (resource) => Effect.promise(() => resource.stop(true)),
  );

  const routeLocally: typeof globalThis.fetch = Object.assign(
    (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request =
        url instanceof Request
          ? new Request(url, init)
          : new Request(String(url), init);

      if (mode === "refused") {
        return runCallback(
          Effect.fail(
            Object.assign(new Error("synthetic-private-marker"), {
              code: "ECONNREFUSED",
            }),
          ),
        );
      }

      const local = Effect.gen(function* () {
        const body = yield* Effect.promise(() => request.text());
        requests.push({
          url: request.url,
          authorization: request.headers.get("authorization"),
          body,
          traceParent: request.headers.get("traceparent"),
        });

        return yield* Effect.tryPromise({
          try: (signal) =>
            fetch(server.url, {
              method: request.method,
              headers: request.headers,
              body,
              signal: AbortSignal.any([signal, request.signal]),
              redirect: request.redirect,
            }),
          catch: () =>
            new ProviderTransportError({
              message: "Local test transport failed.",
            }),
        }).pipe(Effect.tap(() => Deferred.succeed(headers, undefined)));
      });

      return runCallback(local, { signal: request.signal });
    },
    { preconnect: globalThis.fetch.preconnect },
  );

  return { routeLocally, requests, hits, received, headers, bodyCancelled };
});

const run = Effect.fnUntraced(function* (input: {
  provider: "typesafe" | "openrouter";
  mode?: Mode;
  retries?: number;
  timeoutMs?: number;
}) {
  const { provider, mode, retries = 0, timeoutMs = 30000 } = input;
  const { routeLocally, requests, hits } = yield* localProvider(mode);

  const config = decodeClassificationConfig({
    provider,
    model: "selected",
    retries,
    timeoutMs,
  });

  const transport = yield* createHttpProvider({
    config,
    apiKey: Redacted.make("test-key"),
  });

  const result = yield* (yield* createClassification({
    config,
    provider: transport,
  }))
    .classify([
      { id: "first", state: { code: ["work();"] }, question: "first question" },
      {
        id: "second",
        state: { code: ["work();"] },
        question: "second question",
      },
    ])
    .pipe(Effect.provideService(FetchHttpClient.Fetch, routeLocally));

  return { result, requests, hits };
}, Effect.scoped);

describe("provider transport contracts", () => {
  test.each(["typesafe", "openrouter"] as const)(
    "%s uses the documented URL and native probabilities",
    runTest(function* (provider) {
      const { result, requests } = yield* run({ provider });
      const request = requests[0];

      if (!request) {
        throw new Error("no request");
      }

      expect(request.url).toBe(
        provider === "typesafe"
          ? "https://api.typesafe.ai/v1/systemone"
          : "https://openrouter.ai/api/v1/systemone",
      );
      expect(request.authorization).toBe("Bearer test-key");
      expect(request.traceParent).toBeNull();
      expect(request.body).toBe(
        '{"model":"selected","state":{"code":["work();"]},"questions":{"q0":{"type":"noul","instructions":"first question"},"q1":{"type":"noul","instructions":"second question"}}}',
      );
      expect(
        result.outcomes.every(
          (answer) => answer.status === "evaluated" && answer.score === 0.73,
        ),
      ).toBe(true);
      expect(result.executions[0]).toMatchObject({
        requestedModel: "selected",
        returnedModel: "typesafe/jev-1.13-pinned",
        requestId: "remote-request",
        usage: { inputTokens: 123, outputTokens: 0, cost: 0.001 },
      });
    }),
  );
  test.each(["partial", "invalid"] as const)(
    "valid answers survive a %s sibling",
    runTest(function* (mode) {
      const { result } = yield* run({ provider: "openrouter", mode });
      expect(result.outcomes[0]).toMatchObject({
        status: "evaluated",
        score: 0.73,
      });
      expect(result.outcomes[1]).toMatchObject({
        status: "not_evaluated",
        reason: "request_failed",
      });
    }),
  );
  test.each([
    ["bad-envelope", "Invalid classification response envelope at model."],
    [
      "bad-usage",
      "Invalid classification response envelope at usage.output_tokens.",
    ],
    ["bad-json", "Invalid JSON in classification response."],
  ] as const)(
    "%s reports a safe diagnostic without retries",
    runTest(function* (mode, message) {
      const { result, requests } = yield* run({
        provider: "openrouter",
        mode,
        retries: 2,
      });

      expect(requests).toHaveLength(1);
      expect(result.outcomes).toHaveLength(2);

      for (const answer of result.outcomes) {
        expect(answer).toMatchObject({ status: "not_evaluated", message });
      }

      expect(JSON.stringify(result)).not.toContain("synthetic-private-value");
    }),
  );
  test(
    "request timeouts produce explicit failures",
    runTest(function* () {
      const { result } = yield* run({
        provider: "typesafe",
        mode: "slow",
        timeoutMs: 5,
      });

      expect(
        result.outcomes.every((answer) => answer.status === "not_evaluated"),
      ).toBe(true);
      expect(result.executions[0]?.attempts).toBe(1);
    }),
  );
  test(
    "interruption closes a pending body after receiving response headers",
    runTest(function* () {
      const { routeLocally, headers, bodyCancelled } =
        yield* localProvider("open-body");

      const config = decodeClassificationConfig({ retries: 0 });

      const provider = yield* createHttpProvider({
        config,
        apiKey: Redacted.make("test-key"),
      });

      const classification = yield* createClassification({ config, provider });

      const classify = classification.classify([
        { id: "one", question: "classify", state: { code: ["work()"] } },
      ]);

      const fiber = yield* Effect.forkChild(
        classify.pipe(
          Effect.provideService(FetchHttpClient.Fetch, routeLocally),
        ),
      );

      yield* Deferred.await(headers).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(bodyCancelled).pipe(Effect.timeout("2 seconds"));
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true,
      );
    }),
  );
  test.each(["unknown", "bad-envelope"] as const)(
    "%s responses cannot fabricate scores",
    runTest(function* (mode) {
      const { result } = yield* run({ provider: "typesafe", mode });
      expect(
        result.outcomes.every((answer) => answer.status === "not_evaluated"),
      ).toBe(true);
    }),
  );
});

test(
  "provider redirects do not send a second request",
  runTest(function* () {
    const { result, hits } = yield* run({
      provider: "typesafe",
      mode: "redirect",
      retries: 2,
    });

    expect(hits).toEqual(["/"]);
    expect(result.outcomes[0]).toMatchObject({
      status: "not_evaluated",
      reason: "request_failed",
      message: "Classification provider returned HTTP 307.",
    });
  }),
);

const liveCliFixture = Effect.fnUntraced(function* (mode: Mode = "normal") {
  const fs = yield* FileSystem.FileSystem;

  const cwd = yield* fs.makeTempDirectoryScoped({
    prefix: "mushy-local-provider-",
  });

  const directory = join(cwd, "artifacts");
  yield* runCommand({ command: "git", cwd, args: ["init", "-q"] });
  yield* writeText(
    join(cwd, "mushy-lint.yaml"),
    CONFIG.replace(
      "version: 2",
      "version: 2\nclassification: { provider: openrouter, apiKeyEnv: LOCAL_MUSHY_FIXTURE_KEY }",
    ),
  );
  yield* writeText(
    join(cwd, "src/example.ts"),
    "function fixture() { return 1; }",
  );
  yield* writeText(
    join(cwd, "literal.env"),
    "LOCAL_MUSHY_FIXTURE_KEY=local-fixture-value\n",
  );
  const provider = yield* localProvider(mode);

  const command = runCli(cwd).pipe(
    Effect.provide(
      Stdio.layerTest({
        args: Effect.succeed([
          "check",
          "--credential-file",
          "literal.env",
          "--artifacts",
          directory,
        ]),
      }),
    ),
    Effect.provideService(FetchHttpClient.Fetch, provider.routeLocally),
    Effect.provide(SecureRandom.layerWebCrypto),
  );

  return { command, provider, directory };
});

test(
  "CLI uses an explicit file credential and retains scored artifacts from a local provider",
  runTest(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { command, provider, directory } = yield* liveCliFixture();

    const code = yield* command.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFile: (path) =>
          path.endsWith("/src/example.ts")
            ? Effect.die("The CLI should read source in the planning worker.")
            : fs.readFile(path),
      }),
    );

    expect(code).toBe(0);

    const request = provider.requests[0];

    if (request === undefined) {
      return yield* Effect.die("Expected the loopback request.");
    }

    expect(request.authorization).toBe("Bearer local-fixture-value");
    expect(request.url).toBe("https://openrouter.ai/api/v1/systemone");
    const body = yield* decodeRequest(request.body);
    expect(body.state.code).toEqual(["function fixture() { return 1; }"]);

    const report = yield* readJson(
      AnalysisReport,
      join(directory, "report.json"),
    );

    expect(report.results[0]).toMatchObject({
      location: { file: "src/example.ts" },
      state: body.state,
      status: "evaluated",
      score: 0.73,
      executionId: "execution-0",
    });
    expect(yield* readText(join(directory, "exit-status.txt"))).toBe("0\n");
    expect(yield* readText(join(directory, "run.json"))).not.toContain(
      "local-fixture-value",
    );
  }),
);

test(
  "interrupted CLI check writes an incomplete outcome without fabricating a report",
  runTest(function* () {
    const { command, provider, directory } = yield* liveCliFixture("pending");
    const fiber = yield* Effect.forkChild(command);
    yield* Deferred.await(provider.received);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
      true,
    );
    expect(yield* readText(join(directory, "exit-status.txt"))).toBe("130\n");
    expect(yield* readText(join(directory, "outcome.json"))).toContain(
      '"status": "interrupted"',
    );
    expect(yield* exists(join(directory, "report.json"))).toBe(false);
  }),
);

test(
  "a failed ledger write leaves the completed provider report",
  runTest(function* () {
    const fs = yield* FileSystem.FileSystem;
    const ledgerFailed = yield* Deferred.make<void>();
    const { command, directory } = yield* liveCliFixture();

    const result = yield* command.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFileString: (path, data, options) => {
          const file = fs.writeFileString(path, data, options);

          if (path.endsWith("/review.json")) {
            return fs
              .writeFileString(dirname(path), data, options)
              .pipe(Effect.ensuring(Deferred.succeed(ledgerFailed, undefined)));
          }

          return path.endsWith("/report.json")
            ? Deferred.await(ledgerFailed).pipe(Effect.andThen(file))
            : file;
        },
      }),
    );

    expect(result).toBe(2);

    const report = yield* readJson(
      AnalysisReport,
      join(directory, "report.json"),
    );

    expect(report.results[0]).toMatchObject({
      status: "evaluated",
      score: 0.73,
    });
  }),
);

test(
  "connection diagnostics use a safe category without echoing transport details",
  runTest(function* () {
    const { result, hits } = yield* run({
      provider: "typesafe",
      mode: "refused",
    });

    expect(hits).toEqual([]);
    expect(result.outcomes[0]).toMatchObject({
      status: "not_evaluated",
      message: "Classification provider connection was refused.",
    });
    expect(JSON.stringify(result)).not.toContain("synthetic-private-marker");
  }),
);
