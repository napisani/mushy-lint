import { BunServices } from "@effect/platform-bun";
import {
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Schema,
  Scope,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planWorkerLayer } from "../src/plan-worker.ts";

const rejectNetwork: typeof fetch = Object.assign(
  () => Promise.reject(new Error("Test attempted a non-fixture request.")),
  { preconnect: fetch.preconnect },
);

const testServices = Layer.mergeAll(
  BunServices.layer,
  FetchHttpClient.layer,
  planWorkerLayer,
);

type TestServices = Layer.Success<typeof testServices> | Scope.Scope;

export function runTest<Args extends unknown[], A>(
  test: (...args: Args) => Effect.fn.Return<A, unknown, TestServices>,
) {
  const program = Effect.fnUntraced(test);

  return (...args: Args) =>
    Effect.runPromise(
      program(...args).pipe(
        Effect.scoped,
        Effect.provide(testServices),
        Effect.provideService(FetchHttpClient.Fetch, rejectNetwork),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({}),
        ),
      ),
    );
}

export const readText = (path: string | URL) =>
  FileSystem.FileSystem.use((fs) =>
    fs.readFileString(path instanceof URL ? fileURLToPath(path) : path),
  );

export const exists = (path: string | URL) =>
  FileSystem.FileSystem.use((fs) =>
    fs.exists(path instanceof URL ? fileURLToPath(path) : path),
  );

export const writeText = Effect.fnUntraced(function* (
  path: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.writeFileString(path, content);
});

export function suiteDirectory(prefix: string) {
  const scope = Scope.makeUnsafe();

  const create = FileSystem.FileSystem.use((fs) =>
    fs.makeTempDirectoryScoped({ prefix }),
  ).pipe(Scope.provide(scope));

  return { create, close: Scope.close(scope, Exit.void) };
}

export const stageScriptFixture = Effect.fnUntraced(function* (
  cwd: string,
  script: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(import.meta.dir, "..");
  yield* fs.copy(join(root, "src"), join(cwd, "src"));
  yield* fs.makeDirectory(join(cwd, "scripts"));
  yield* fs.copyFile(
    join(root, "scripts", script),
    join(cwd, "scripts", script),
  );
  yield* fs.symlink(join(root, "node_modules"), join(cwd, "node_modules"));
});

export const decodeJson = <S extends Schema.Constraint>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

export const readJson = <S extends Schema.Constraint>(
  schema: S,
  path: string | URL,
) => readText(path).pipe(Effect.flatMap(decodeJson(schema)));

export const CONFIG = `version: 2
fileSets:
  source:
    include: ["src/**/*.ts", "src/**/*.tsx"]
    exclude: ["src/skip/**"]
targets:
  function:
    language: typescript
    root: code
    query: |
      (function_declaration) @code
      (function_expression) @code
      (arrow_function) @code
      (method_definition) @code
conditions:
  catches:
    language: typescript
    query: |
      (try_statement handler: (catch_clause))
sections:
  - name: ts
    language: typescript
    files: source
    rules:
      - id: catch
        target: function
        includeIf: catches
        score: Does \`code\` discard errors?
      - id: purpose
        target: function
        score: Does \`code\` have one purpose?
`;
