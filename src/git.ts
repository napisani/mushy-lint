import { Effect, Option, Schema } from "effect";
import { runCommand } from "./command.ts";

/** Inclusive 1-based line range in the new version of a file. */
export interface LineRange {
  start: number;
  end: number;
}

export type ChangedLines = Map<string, LineRange[]>;

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses `git diff -U0` output into the added/modified line ranges of each file. */
export function parseUnifiedDiff(diff: string): ChangedLines {
  const changed: ChangedLines = new Map();
  let ranges: LineRange[] | null = null;
  let hunkLines = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      ranges = null;
      hunkLines = 0;
      continue;
    }

    if (hunkLines > 0) {
      if (line.startsWith("+") || line.startsWith("-")) {
        hunkLines--;
      } else if (line.startsWith(" ") || line === "") {
        hunkLines -= 2;
      }

      continue;
    }

    if (line.startsWith("+++ ")) {
      const path = line.slice(4);
      ranges = path === "/dev/null" ? null : [];

      if (ranges) {
        changed.set(path.replace(/^b\//, ""), ranges);
      }

      continue;
    }

    const hunk = HUNK.exec(line);

    if (!hunk || !ranges) {
      continue;
    }

    const start = Number(hunk[2]);
    const count = Number(hunk[3] ?? 1);
    hunkLines = Number(hunk[1] ?? 1) + count;

    // A zero count is a pure deletion; nothing in the new file changed.
    if (count > 0) {
      ranges.push({ start, end: start + count - 1 });
    }
  }

  return changed;
}

export function overlaps(ranges: LineRange[], start: number, end: number): boolean {
  return ranges.some((r) => r.start <= end && start <= r.end);
}

/** Revisions passed to Git must not be empty or resemble an option. */
export const DiffRef = Schema.NonEmptyString.check(
  Schema.isPattern(/^[^-]/, { message: "diff requires a revision, not a Git option" }),
);

/** Lines changed in the working tree relative to `ref`, with paths relative to `cwd`. */
export const changedLinesSince = Effect.fn("Git.changedLines")(function* (input: { ref: string; cwd: string }) {
  const ref = yield* Schema.decodeUnknownEffect(DiffRef)(input.ref);

  // Explicit prefixes override user config such as diff.noprefix.
  const diff = yield* runCommand({
    command: "git",
    cwd: input.cwd,
    env: { GIT_NO_LAZY_FETCH: "1" },
    args: [
      "diff",
      "-U0",
      "--inter-hunk-context=0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--relative",
      ref,
      "--",
    ],
  });

  return parseUnifiedDiff(diff);
});

/** Tracked and untracked-but-not-ignored files under `paths`, relative to `cwd`. */
export const listFiles = Effect.fn("Git.listFiles")(function* (input: { cwd: string; paths: readonly string[] }) {
  const out = yield* runCommand({
    command: "git",
    cwd: input.cwd,
    args: ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...input.paths],
  });

  return out.split("\0").filter((path) => path.length > 0);
});

export const gitProvenance = Effect.fn("Git.provenance")(function* (cwd: string) {
  const head = yield* Effect.option(runCommand({ command: "git", cwd, args: ["rev-parse", "--verify", "HEAD"] }));
  const status = yield* Effect.option(runCommand({ command: "git", cwd, args: ["status", "--porcelain", "-z"] }));

  return {
    head: Option.map(head, (text) => text.trim()).pipe(Option.getOrNull),
    dirty: Option.map(status, (text) => text.length > 0).pipe(Option.getOrNull),
  };
});
