import { expect, test } from "bun:test";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Schedule,
} from "effect";
import { join } from "node:path";
import { captureCommand, runCommand } from "../src/command.ts";
import {
  exists,
  readText,
  runTest,
  stageScriptFixture,
  writeText,
} from "./helpers.ts";

const buildFixture = Effect.fnUntraced(function* (
  mode: "ok" | "failure" | "invalid" | "fetch-failure",
) {
  const fs = yield* FileSystem.FileSystem;

  const cwd = yield* fs.makeTempDirectoryScoped({
    prefix: "mushy-build-grammar-",
  });

  const repo = join(cwd, "repo");
  const temp = join(cwd, "temp");
  yield* fs.makeDirectory(repo);
  yield* fs.makeDirectory(temp);
  yield* writeText(join(repo, "LICENSE"), "local grammar fixture\n");
  yield* writeText(join(repo, "grammar.js"), "ROOT GRAMMAR\n");
  yield* writeText(
    join(repo, "typescript/grammar.js"),
    "TYPE SCRIPT GRAMMAR\n",
  );
  yield* writeText(join(repo, "tsx/grammar.js"), "TSX GRAMMAR\n");
  yield* Effect.forEach(
    [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@localhost",
        "commit",
        "-qm",
        "fixture",
      ],
    ],
    (args) => runCommand({ command: "git", args, cwd: repo }),
  );

  const rev = (yield* runCommand({
    command: "git",
    args: ["rev-parse", "HEAD"],
    cwd: repo,
  })).trim();

  const remote = "https://grammar-fixture.invalid/local";

  const variants = {
    "typescript.wasm": "typescript",
    "tsx.wasm": "tsx",
    "root.variant.wasm": ".",
  };

  const builds =
    mode === "invalid" ? { ...variants, "../out.wasm": "." } : variants;

  yield* writeText(
    join(cwd, "grammars/grammars.json"),
    JSON.stringify({
      typescript: {
        repo: remote,
        rev,
        builds,
      },
    }),
  );

  yield* stageScriptFixture(cwd, "build-grammars.ts");
  const compiler = join(cwd, "bin/tree-sitter");
  yield* writeText(
    compiler,
    `#!/bin/sh\nset -eu\ncat >/dev/null\nprintf '%s\\n' 'offline compiler notice' >&2\n[ "$1 $2 $3" = 'build --wasm -o' ]\nprintf '%s\\n' "${"$"}{4##*/}" >> compiler-invocations\n${
      mode === "failure" ? "exit 19" : 'cp "$5/grammar.js" "$4"'
    }\n`,
  );
  yield* fs.chmod(compiler, 0o755);

  const result = yield* captureCommand({
    command: process.execPath,
    cwd,
    args: ["scripts/build-grammars.ts"],
    env: {
      PATH: `bin:${process.env.PATH ?? ""}`,
      TMPDIR: temp,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${
        mode === "fetch-failure"
          ? join(cwd, "nonexistent-pinned-repository")
          : repo
      }.insteadOf`,
      GIT_CONFIG_VALUE_0: remote,
      GIT_ALLOW_PROTOCOL: "file",
    },
  });

  expect(yield* fs.readDirectory(temp)).toEqual([]);

  return { cwd, result };
});

test(
  "grammar rebuild copies licenses and compiles both pinned variants in order",
  runTest(function* () {
    const { cwd, result } = yield* buildFixture("ok");
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("offline compiler notice");
    expect(
      result.stdout
        .split("\n")
        .slice(0, 2)
        .map((line) => line.split(" from ")[0]),
    ).toEqual([
      "built typescript/typescript.wasm",
      "built typescript/tsx.wasm",
    ]);
    expect(yield* readText(join(cwd, "grammars/typescript/LICENSE"))).toBe(
      "local grammar fixture\n",
    );
    expect(
      yield* readText(join(cwd, "grammars/typescript/typescript.wasm")),
    ).toBe("TYPE SCRIPT GRAMMAR\n");
    expect(yield* readText(join(cwd, "grammars/typescript/tsx.wasm"))).toBe(
      "TSX GRAMMAR\n",
    );
    expect(
      yield* readText(join(cwd, "grammars/typescript/root.variant.wasm")),
    ).toBe("ROOT GRAMMAR\n");
  }),
);

test(
  "compiler failure releases the checkout without building the next variant",
  runTest(function* () {
    const { cwd, result } = yield* buildFixture("failure");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("tree-sitter exited 19");
    expect(yield* readText(join(cwd, "compiler-invocations"))).toBe(
      "typescript.wasm\n",
    );
    expect(yield* exists(join(cwd, "grammars/typescript/tsx.wasm"))).toBe(
      false,
    );
  }),
);

test(
  "subprocess interruption escalates when the child ignores SIGTERM",
  runTest(function* () {
    const fs = yield* FileSystem.FileSystem;

    const cwd = yield* fs.makeTempDirectoryScoped({
      prefix: "mushy-child-shutdown-",
    });

    const ready = join(cwd, "ready");
    const child = join(cwd, "resist.js");
    yield* writeText(
      child,
      `process.on("SIGTERM", () => {}); await Bun.write(${JSON.stringify(ready)}, "ready"); await Bun.sleep(3000);`,
    );

    const fiber = yield* Effect.forkChild(
      captureCommand({ command: process.execPath, cwd, args: [child] }),
    );

    yield* Effect.repeat(exists(ready), {
      schedule: Schedule.spaced("10 millis"),
      until: (value) => value,
    }).pipe(Effect.timeout("2 seconds"));
    const [elapsed] = yield* Effect.timed(Fiber.interrupt(fiber));
    const exit = yield* Fiber.await(fiber);
    expect(Duration.toMillis(elapsed)).toBeLessThan(2000);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
      true,
    );
  }),
);

test(
  "invalid grammar output names are rejected rather than dropped",
  runTest(function* () {
    const { cwd, result } = yield* buildFixture("invalid");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("../out.wasm");
    expect(yield* exists(join(cwd, "grammars/typescript/LICENSE"))).toBe(false);
  }),
);

test(
  "a failed grammar fetch preserves Git's local diagnostic",
  runTest(function* () {
    const { result } = yield* buildFixture("fetch-failure");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("nonexistent-pinned-repository");
    expect(result.stderr).toContain("git exited");
  }),
);
