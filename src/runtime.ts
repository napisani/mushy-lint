import { Cause, Context, Effect, Exit, Runtime } from "effect";

export function runtimeExitCode<A, E>(exit: Exit.Exit<A, E>): number {
  let code = 1;
  Runtime.defaultTeardown(exit, (status) => {
    code = status;
  });

  return code;
}

const launch = Runtime.makeRunMain(({ fiber, teardown }) => {
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const interrupt = (status: number) => {
    if (deadline === undefined) {
      const annotations = Context.make(Runtime.InterruptExitCode, status);

      const interrupted = Exit.failCause(
        Cause.annotate(Cause.interrupt(fiber.id), annotations),
      );

      // A blocked OS call can keep an uninterruptible finalizer from returning.
      deadline = setTimeout(
        () => teardown(interrupted, (code) => process.exit(code)),
        7000,
      );
      fiber.interruptUnsafe(fiber.id, annotations);
    }
  };

  const sigint = () => interrupt(130);
  const sigterm = () => interrupt(143);

  // BunRuntime treats SIGTERM as SIGINT; shell callers distinguish them.
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  fiber.addObserver((exit) => {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
    teardown(exit, (code) => {
      if (deadline !== undefined) {
        clearTimeout(deadline);
        process.exit(code);
      }

      if (code !== 0) {
        process.exitCode = code;
      }
    });
  });
});

/** Run the CLI and deliver pending host signals before resolving its exit. */
export function runMain<A, E>(
  program: Effect.Effect<A, E>,
  options?: Parameters<typeof launch<A, E>>[1],
) {
  // Bun dispatches signal callbacks only after yielding to the host event loop.
  const drainSignals = Effect.callback<void>((resume) => {
    setImmediate(() => resume(Effect.void));
  });

  launch(program.pipe(Effect.ensuring(drainSignals)), options);
}
