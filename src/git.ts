import { Effect, Option, Schema } from "effect";
import { parseUnifiedDiff } from "./changed-lines.ts";
import { runCommand } from "./command.ts";

/** Revisions passed to Git must not be empty or resemble an option. */
export const DiffRef = Schema.NonEmptyString.check(
  Schema.isPattern(/^[^-]/, {
    message: "diff requires a revision, not a Git option",
  }),
);

/** Lines changed in the working tree relative to `ref`, with paths relative to `cwd`. */
export const changedLinesSince = Effect.fn("Git.changedLines")(
  function* (input: { ref: string; cwd: string }) {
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
  },
);

/** Tracked and untracked-but-not-ignored files under `paths`, relative to `cwd`. */
export const listFiles = Effect.fn("Git.listFiles")(function* (input: {
  cwd: string;
  paths: readonly string[];
}) {
  const out = yield* runCommand({
    command: "git",
    cwd: input.cwd,
    args: [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...input.paths,
    ],
  });

  return out.split("\0").filter((path) => path.length > 0);
});

export const gitProvenance = Effect.fn("Git.provenance")(function* (
  cwd: string,
) {
  const head = yield* Effect.option(
    runCommand({
      command: "git",
      cwd,
      args: ["rev-parse", "--verify", "HEAD"],
    }),
  );

  const status = yield* Effect.option(
    runCommand({ command: "git", cwd, args: ["status", "--porcelain", "-z"] }),
  );

  return {
    head: Option.map(head, (text) => text.trim()).pipe(Option.getOrNull),
    dirty: Option.map(status, (text) => text.length > 0).pipe(Option.getOrNull),
  };
});
