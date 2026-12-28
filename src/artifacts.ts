import { Effect, FileSystem, Predicate, Result, Schema } from "effect";
import { join } from "node:path";
import type { AnalysisReport } from "./model.ts";

class ArtifactDirectoryExists extends Schema.TaggedError<ArtifactDirectoryExists>()(
  "ArtifactDirectoryExists",
  { message: Schema.String },
) {}

export const createArtifacts = Effect.fn("Artifacts.create")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // Refuse existing directories, including links to another review.
  yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(
    Effect.mapError((error) =>
      Predicate.isTagged(error.reason, "AlreadyExists")
        ? new ArtifactDirectoryExists({
            message: `EEXIST: artifact directory already exists: ${directory}`,
          })
        : error,
    ),
  );
});

export const writeArtifact = Effect.fnUntraced(function* (input: {
  directory: string;
  name: string;
  content: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(join(input.directory, input.name), input.content, {
    mode: 0o600,
    flag: "wx",
  });
});

export const writeArtifacts = Effect.fnUntraced(function* (
  directory: string,
  files: Readonly<Record<string, string>>,
) {
  const writes = yield* Effect.all(
    Object.entries(files).map(([name, content]) =>
      writeArtifact({ directory, name, content }),
    ),
    { concurrency: "unbounded", mode: "result" },
  );

  yield* Effect.fromResult(Result.all(writes));
});

// Some filesystems report EPERM rather than ENOTSUP for missing link support.
const UnavailableLink = Schema.is(
  Schema.Struct({
    code: Schema.Literals(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"]),
  }),
);

export const writeTerminalArtifacts = Effect.fnUntraced(function* (
  directory: string,
  files: Readonly<Record<string, string>>,
  code: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const name = "exit-status.txt";

  const staging = yield* Effect.gen(function* () {
    yield* writeArtifacts(directory, files);

    const scratch = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory, prefix: ".terminal-" }),
      (path) =>
        fs
          .remove(path, { force: true, recursive: true })
          .pipe(
            Effect.interruptible,
            Effect.timeout("1 second"),
            Effect.ignore,
          ),
    );

    yield* writeArtifact({ directory: scratch, name, content: `${code}\n` });

    return join(scratch, name);
  }).pipe(Effect.interruptible, Effect.timeout("5 seconds"));

  const target = join(directory, name);

  yield* fs.link(staging, target).pipe(
    Effect.catchIf(
      (error) => UnavailableLink(error.cause),
      (unsupported) =>
        Effect.gen(function* () {
          // Only this run writes in its newly created private directory.
          const absent = yield* fs.lstat(target).pipe(
            Effect.as(false),
            Effect.catchReason("PlatformError", "NotFound", () =>
              Effect.succeed(true),
            ),
          );

          if (!absent) {
            return yield* unsupported;
          }

          yield* fs.rename(staging, target);
        }),
    ),
  );
});

export function reviewLedger(report: AnalysisReport) {
  return report.results.map((result) => ({
    id: result.id,
    section: result.section,
    rule: result.rule,
    location: result.location,
    question: result.question,
    status: result.status,
    assessment:
      result.status === "evaluated"
        ? { score: result.score }
        : { reason: result.reason, message: result.message },
    decision: null,
    evidence: "",
    nextAction: "",
  }));
}
