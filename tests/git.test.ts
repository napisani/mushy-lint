import { Effect, FileSystem } from "effect";
import { runCommand } from "../src/command.ts";
import { runTest, writeText } from "./helpers.ts";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { overlaps, parseUnifiedDiff } from "../src/changed-lines.ts";
import { changedLinesSince, listFiles } from "../src/git.ts";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -3 +3 @@ export const a = 1;
-old
+new
@@ -10,0 +11,3 @@ function f() {
+one
+two
+three
@@ -20,2 +23,0 @@
-gone
-gone
diff --git a/src/removed.ts b/src/removed.ts
deleted file mode 100644
--- a/src/removed.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-x
-y
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+x
+y
`;

describe("parseUnifiedDiff", () => {
  test("collects added line ranges per file, ignoring pure deletions and deleted files", () => {
    expect(parseUnifiedDiff(DIFF)).toEqual(
      new Map([
        [
          "src/a.ts",
          [
            { start: 3, end: 3 },
            { start: 11, end: 13 },
          ],
        ],
        ["src/new.ts", [{ start: 1, end: 2 }]],
      ]),
    );
  });
});

test("hunk content cannot change the reported file", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+++ new header text",
    "@@ -3 +3 @@",
    "-old",
    "+new",
  ].join("\n");

  expect(parseUnifiedDiff(diff)).toEqual(
    new Map([
      [
        "src/a.ts",
        [
          { start: 1, end: 1 },
          { start: 3, end: 3 },
        ],
      ],
    ]),
  );
});

test(
  "diff ignores user inter-hunk context settings",
  runTest(function* () {
    const cwd = yield* FileSystem.FileSystem.use((fs) =>
      fs.makeTempDirectoryScoped({ prefix: "mushy-diff-settings-" }),
    );

    const file = join(cwd, "source.ts");
    yield* Effect.forEach(
      [
        ["init", "-q"],
        ["config", "diff.interHunkContext", "2"],
        ["config", "diff.suppressBlankEmpty", "true"],
      ],
      (args) => runCommand({ command: "git", cwd, args }),
    );
    yield* writeText(
      file,
      "before\n\nbefore\nstable\nstable\nstable\nbefore\n",
    );
    yield* runCommand({ command: "git", cwd, args: ["add", "-A"] });
    yield* runCommand({
      command: "git",
      cwd,
      args: [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@localhost",
        "commit",
        "-qm",
        "base",
      ],
    });
    yield* writeText(file, "after\n\nafter\nstable\nstable\nstable\nafter\n");
    expect(yield* changedLinesSince({ cwd, ref: "HEAD" })).toEqual(
      new Map([
        [
          "source.ts",
          [
            { start: 1, end: 1 },
            { start: 3, end: 3 },
            { start: 7, end: 7 },
          ],
        ],
      ]),
    );
  }),
);

test(
  "file discovery preserves a BOM character at the start of a filename",
  runTest(function* () {
    const cwd = yield* FileSystem.FileSystem.use((fs) =>
      fs.makeTempDirectoryScoped({ prefix: "mushy-bom-path-" }),
    );

    yield* runCommand({ command: "git", cwd, args: ["init", "-q"] });
    const file = "\uFEFFfixture.ts";
    yield* writeText(join(cwd, file), "const value = 1;");
    expect(yield* listFiles({ cwd, paths: [file] })).toEqual([file]);
  }),
);

describe("changedLinesSince", () => {
  test(
    "reports paths relative to cwd regardless of the user's diff prefix config",
    runTest(function* () {
      const repo = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped({ prefix: "mushy-lint-git-" }),
      );

      yield* Effect.forEach(
        [
          ["init", "-q"],
          ["config", "diff.mnemonicPrefix", "true"],
          ["config", "user.email", "t@t"],
          ["config", "user.name", "t"],
        ],
        (args) => runCommand({ command: "git", cwd: repo, args }),
      );

      const paths = [
        "a.ts",
        "with space.ts",
        "café.ts",
        'a"b.ts',
        "line\nbreak.ts",
      ];

      yield* Effect.forEach(paths, (path) =>
        writeText(join(repo, "pkg", path), "one\ntwo\n"),
      );
      yield* runCommand({ command: "git", cwd: repo, args: ["add", "-A"] });
      yield* runCommand({
        command: "git",
        cwd: repo,
        args: ["commit", "-qm", "init"],
      });
      yield* Effect.forEach(paths, (path) =>
        writeText(join(repo, "pkg", path), "one\nTWO\nthree\n"),
      );

      const changed = yield* changedLinesSince({
        ref: "HEAD",
        cwd: join(repo, "pkg"),
      });

      expect(changed).toEqual(
        new Map(paths.map((path) => [path, [{ start: 2, end: 3 }]])),
      );
    }),
  );
});

test(
  "file discovery preserves Unicode, quoted, and newline-containing paths",
  runTest(function* () {
    const repo = yield* FileSystem.FileSystem.use((fs) =>
      fs.makeTempDirectoryScoped({ prefix: "mushy-paths-" }),
    );

    yield* runCommand({ command: "git", cwd: repo, args: ["init", "-q"] });
    const paths = ["src/résumé.ts", 'src/a"b.ts', "src/line\nbreak.ts"];
    yield* Effect.forEach(paths, (path) =>
      writeText(join(repo, path), "const value = 1;"),
    );
    expect((yield* listFiles({ cwd: repo, paths: ["src"] })).sort()).toEqual(
      paths.sort(),
    );
  }),
);

describe("overlaps", () => {
  const ranges = [{ start: 11, end: 13 }];
  test("detects partial and enclosing overlap", () => {
    expect(overlaps(ranges, 13, 20)).toBe(true);
    expect(overlaps(ranges, 1, 50)).toBe(true);
  });
  test("adjacent is not overlapping", () => {
    expect(overlaps(ranges, 14, 15)).toBe(false);
    expect(overlaps(ranges, 5, 10)).toBe(false);
  });
});
