#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import { runMain } from "../src/runtime.ts";
import { Console, Effect, FileSystem, Schema } from "effect";
import { join, resolve } from "node:path";
import { runCommand } from "../src/command.ts";

const Name = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const WasmFile = Schema.String.check(Schema.isPattern(/^[\w-][\w.-]*\.wasm$/));

const SourceDir = Schema.String.check(
  Schema.isPattern(/^(?:\.|[\w-]+(?:\/[\w-]+)*)$/),
);

const Pins = Schema.Record(
  Schema.String,
  Schema.Struct({
    repo: Schema.String.check(
      Schema.isPattern(/^https:\/\/[\w.-]+\/[\w./-]+$/),
    ),
    rev: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
    builds: Schema.Record(Schema.String, SourceDir).check(
      Schema.isPropertyNames(WasmFile),
    ),
  }),
).check(Schema.isPropertyNames(Name));

const rebuild = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const grammarsDir = resolve(import.meta.dir, "../grammars");
  const maintenanceDirectory = process.cwd();

  const pins = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Pins))(
    yield* fs.readFileString(join(grammarsDir, "grammars.json")),
  );

  for (const [name, pin] of Object.entries(pins)) {
    yield* Effect.gen(function* () {
      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: `grammar-${name}-`,
      });

      yield* Effect.forEach(
        [
          ["init", "-q"],
          ["fetch", "-q", "--depth", "1", pin.repo, pin.rev],
          ["checkout", "-q", "FETCH_HEAD"],
        ],
        (args) =>
          runCommand({
            command: "git",
            output: "inherit",
            cwd: maintenanceDirectory,
            args: ["-C", cwd, ...args],
          }),
        { discard: true },
      );
      const outDir = join(grammarsDir, name);
      yield* fs.makeDirectory(outDir, { recursive: true });
      yield* fs.copyFile(join(cwd, "LICENSE"), join(outDir, "LICENSE"));

      for (const [wasm, sourceDir] of Object.entries(pin.builds)) {
        yield* runCommand({
          command: "tree-sitter",
          output: "inherit",
          cwd: maintenanceDirectory,
          args: [
            "build",
            "--wasm",
            "-o",
            join(outDir, wasm),
            join(cwd, sourceDir),
          ],
        });
        yield* Console.log(
          `built ${name}/${wasm} from ${pin.rev.slice(0, 12)}`,
        );
      }
    }).pipe(Effect.scoped);
  }
});

runMain(
  rebuild.pipe(
    Effect.catch((error) =>
      Console.error(error.message).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
    Effect.provide(BunServices.layer),
  ),
);
