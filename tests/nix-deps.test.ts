import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { join } from "node:path";
import { captureCommand } from "../src/command.ts";
import { readJson, runTest, stageScriptFixture, writeText } from "./helpers.ts";

const prepare = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "mushy-nix-deps-" });

  yield* stageScriptFixture(cwd, "generate-nix-deps.ts");

  return cwd;
});

const Manifest = Schema.Struct({
  lockHash: Schema.String,
  packages: Schema.Record(
    Schema.String,
    Schema.Struct({ url: Schema.String, hash: Schema.String }),
  ),
});

const fixture = {
  workspaces: { "": { dependencies: { dep: "1.0.0" } } },
  packages: {
    dep: ["dep@1.0.0", "", { dependencies: { child: "2.0.0" } }, "sha512-dep"],
    child: ["child@2.0.0", "", {}, "sha512-child"],
    unused: ["unused@3.0.0", "", {}, "sha512-unused"],
  },
};

function run(cwd: string, check = false) {
  return captureCommand({
    command: process.execPath,
    cwd,
    args: [
      join(cwd, "scripts/generate-nix-deps.ts"),
      ...(check ? ["--check"] : []),
    ],
  });
}

test(
  "Nix dependencies include the runtime closure and preserve integrity hashes",
  runTest(function* () {
    const cwd = yield* prepare();
    yield* writeText(join(cwd, "bun.lock"), JSON.stringify(fixture));
    expect((yield* run(cwd)).code).toBe(0);
    const manifest = yield* readJson(Manifest, join(cwd, "nix-deps.json"));
    expect(Object.keys(manifest.packages)).toEqual(["child", "dep"]);
    expect(manifest.packages.dep).toEqual({
      url: "https://registry.npmjs.org/dep/-/dep-1.0.0.tgz",
      hash: "sha512-dep",
    });
    expect((yield* run(cwd, true)).code).toBe(0);
    yield* writeText(join(cwd, "bun.lock"), `${JSON.stringify(fixture)}\n`);
    const stale = yield* run(cwd, true);
    expect(stale.code).not.toBe(0);
    expect(stale.stderr).toContain("manifest is stale");
  }),
);

test(
  "platform-specific runtime packages require explicit packaging",
  runTest(function* () {
    const cwd = yield* prepare();
    yield* writeText(
      join(cwd, "bun.lock"),
      JSON.stringify({
        ...fixture,
        packages: {
          ...fixture.packages,
          dep: ["dep@1.0.0", "", { os: "darwin" }, "sha512-dep"],
        },
      }),
    );
    const result = yield* run(cwd);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("platform-specific packaging");
  }),
);

test(
  "nested runtime versions cannot silently use the root version",
  runTest(function* () {
    const cwd = yield* prepare();
    yield* writeText(
      join(cwd, "bun.lock"),
      JSON.stringify({
        ...fixture,
        packages: {
          ...fixture.packages,
          "dep/child": ["child@1.0.0", "", {}, "sha512-child"],
        },
      }),
    );
    const result = yield* run(cwd);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("nested version packaging");
  }),
);

test(
  "invalid lockfile dependency keys cannot disappear during decoding",
  runTest(function* () {
    const cwd = yield* prepare();
    yield* writeText(
      join(cwd, "bun.lock"),
      JSON.stringify({
        ...fixture,
        workspaces: { "": { dependencies: { "dep ": "1.0.0" } } },
      }),
    );
    const result = yield* run(cwd);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('"dep "');
  }),
);
