import { expect, test } from "bun:test";
import { Effect, FileSystem, Redacted } from "effect";
import { join } from "node:path";
import { createLiveClassification } from "../src/classification.ts";
import { decodeClassificationConfig } from "../src/config.ts";
import {
  classificationCredential,
  processEnvironment,
} from "../src/credentials.ts";
import { exists, runTest, writeText } from "./helpers.ts";

const key = "MUSHY_CREDENTIAL_FILE_TEST_KEY";

const config = decodeClassificationConfig({
  provider: "openrouter",
  apiKeyEnv: key,
});

const fixture = Effect.fnUntraced(function* () {
  const directory = yield* FileSystem.FileSystem.use((fs) =>
    fs.makeTempDirectoryScoped({ prefix: "mushy-credentials-" }),
  );

  const path = join(directory, ".env");
  yield* writeText(
    path,
    `export ${key}="literal $(touch should-not-exist) # quoted"\nMUSHY_CREDENTIAL_UNRELATED=not-injected\n`,
  );

  return { directory, path };
});

test(
  "reads only the selected literal key without shell execution or environment injection",
  runTest(function* () {
    const { directory, path } = yield* fixture();
    const secret = yield* classificationCredential({ config, file: path });
    expect(Redacted.value(secret)).toBe(
      "literal $(touch should-not-exist) # quoted",
    );
    expect(JSON.stringify(secret)).not.toContain("should-not-exist");
    expect(process.env[key]).toBeUndefined();
    expect(process.env.MUSHY_CREDENTIAL_UNRELATED).toBeUndefined();
    expect(yield* exists(join(directory, "should-not-exist"))).toBe(false);
  }),
);

test(
  "environment wins over an explicitly named file",
  runTest(function* () {
    const { directory } = yield* fixture();

    const envName = "MUSHY_LINT_TEST_ENV_PRECEDENCE";
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const old = process.env[envName];
        process.env[envName] = "environment-value";

        return old;
      }),
      (old) =>
        Effect.sync(() => {
          if (old === undefined) {
            delete process.env[envName];
          } else {
            process.env[envName] = old;
          }
        }),
    );

    const secret = yield* classificationCredential({
      config: { ...config, apiKeyEnv: envName },
      file: join(directory, "missing"),
    }).pipe(Effect.provide(processEnvironment));

    expect(Redacted.value(secret)).toBe("environment-value");
  }),
);

test(
  "missing keys and missing files are distinct failures and reveal no values",
  runTest(function* () {
    const { directory, path } = yield* fixture();
    const missing = { ...config, apiKeyEnv: "MUSHY_NO_SUCH_KEY" };

    const absent = yield* Effect.flip(
      classificationCredential({ config: missing, file: path }),
    );

    expect(absent.message).toContain("Missing classification credential");
    expect(absent.message).not.toContain("not-injected");

    const unreadable = yield* Effect.flip(
      classificationCredential({ config, file: join(directory, "missing") }),
    );

    expect(unreadable.message).toContain("Unable to read credential file");
  }),
);

test(
  "empty classification never reads a credential file",
  runTest(function* () {
    const { directory } = yield* fixture();

    const classification = yield* createLiveClassification({
      config,
      credentialFile: join(directory, "missing"),
    });

    expect(yield* classification.classify([])).toEqual({
      outcomes: [],
      executions: [],
    });
  }),
);
