import { expect, test } from "bun:test";
import { FileSystem } from "effect";
import { join } from "node:path";
import { captureCommand, runCommand } from "../src/command.ts";
import { PlanWithCoverage } from "../src/model.ts";
import { decodeJson, runTest, writeText } from "./helpers.ts";

test(
  "the standalone executable plans TypeScript and TSX evidence without a provider",
  runTest(function* () {
    const fs = yield* FileSystem.FileSystem;

    const cwd = yield* fs.makeTempDirectoryScoped({
      prefix: "mushy-compiled-worker-",
    });

    const root = join(import.meta.dir, "..");
    const executable = join(cwd, "mushy-lint");

    const build = yield* captureCommand({
      command: process.execPath,
      args: ["run", "build:bin", "--outfile", executable],
      cwd: root,
    });

    expect({
      code: build.code,
      log: build.stdout + build.stderr,
    }).toMatchObject({ code: 0 });
    yield* fs.copyFile(
      join(root, "examples/code-style.yaml"),
      join(cwd, "rules.yaml"),
    );
    yield* fs.copyFile(
      join(import.meta.dir, "fixtures/smoke.ts"),
      join(cwd, "smoke.ts"),
    );
    yield* writeText(
      join(cwd, "smoke.tsx"),
      "// JSX paired with the TS fixture.\nexport const view = <div />;\n",
    );
    yield* runCommand({ command: "git", args: ["init", "-q"], cwd });

    const result = yield* captureCommand({
      command: "env",
      args: [
        "-i",
        `HOME=${cwd}`,
        `PATH=${process.env.PATH ?? ""}`,
        "GIT_CONFIG_NOSYSTEM=1",
        "BUN_CONFIG_NO_INSTALL=1",
        executable,
        "check",
        "--config",
        "rules.yaml",
        "--dry-run",
        "--format",
        "json",
        "smoke.ts",
        "smoke.tsx",
      ],
      cwd,
    });

    expect({ code: result.code, stderr: result.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
    const plan = yield* decodeJson(PlanWithCoverage)(result.stdout);

    expect(plan.sources.map((source) => source.file)).toEqual([
      "smoke.ts",
      "smoke.tsx",
    ]);
    expect(
      plan.evaluations
        .filter((evaluation) => evaluation.rule === "comment.narrates-code")
        .map((evaluation) => evaluation.state.code?.[0]),
    ).toEqual([
      expect.stringContaining("export function load()"),
      "export const view = <div />;",
    ]);
  }),
  30000,
);
