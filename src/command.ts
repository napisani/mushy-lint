import { Channel, Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class CommandFailed
  extends Schema.TaggedError<CommandFailed>()("CommandFailed", { message: Schema.String, code: Schema.Int }) {}

export const captureCommand = Effect.fnUntraced(
  function* (
    input: {
      command: string;
      args: readonly string[];
      cwd: string;
      env?: Record<string, string | undefined>;
      output?: "inherit";
    },
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const child = yield* spawner.spawn(
      ChildProcess.make(input.command, input.args, {
        cwd: input.cwd,
        env: input.env,
        extendEnv: true,
        forceKillAfter: "500 millis",
        stdin: "ignore",
        stdout: input.output ?? "pipe",
        stderr: input.output ?? "pipe",
      }),
    );

    return yield* Effect.all({
      code: child.exitCode.pipe(Effect.map(Number)),
      stdout: child.stdout.pipe(
        Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
        Stream.mkString,
      ),
      stderr: child.stderr.pipe(
        Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
        Stream.mkString,
      ),
    }, { concurrency: "unbounded" });
  },
  Effect.scoped,
);

export const runCommand = Effect.fnUntraced(function* (input: Parameters<typeof captureCommand>[0]) {
  const result = yield* captureCommand(input);

  if (result.code !== 0) {
    return yield* new CommandFailed({
      code: result.code,
      message: `${input.command} exited ${result.code}`,
    });
  }

  return result.stdout;
});
