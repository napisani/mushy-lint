import { BunServices } from "@effect/platform-bun";
import { runMain } from "../src/runtime.ts";
import { Console, Effect, FileSystem, Schema, Stdio } from "effect";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeYaml } from "../src/text.ts";

const PackageName = Schema.String.check(
  Schema.isPattern(/^(@[\w-][\w.-]*\/)?[\w-][\w.-]*$/),
);

const DependencyEntries = Schema.Record(Schema.String, Schema.String).check(
  Schema.isPropertyNames(PackageName),
);

const Dependencies = DependencyEntries.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed({})),
);

const Package = Schema.Tuple([
  Schema.String.check(
    Schema.isPattern(/^(@[\w-][\w.-]*\/)?[\w-][\w.-]*@[^@/]+$/),
  ),
  Schema.Literal(""),
  Schema.Struct({
    dependencies: Dependencies,
    optionalDependencies: Dependencies,
    os: Schema.optionalKey(Schema.String),
    cpu: Schema.optionalKey(Schema.String),
  }),
  Schema.String.check(Schema.isPattern(/^sha512-/)),
]);

const Lock = Schema.Struct({
  workspaces: Schema.Struct({
    "": Schema.Struct({ dependencies: DependencyEntries }),
  }),
  packages: Schema.Record(Schema.String, Package),
});

class NixPackagingError extends Schema.TaggedError<NixPackagingError>()(
  "NixPackagingError",
  { message: Schema.String },
) {}

const lockPath = fileURLToPath(new URL("../bun.lock", import.meta.url));

const manifestPath = fileURLToPath(
  new URL("../nix-deps.json", import.meta.url),
);

const generate = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const argv = yield* Stdio.Stdio.use((stdio) => stdio.args);
  const lockText = yield* fs.readFileString(lockPath);

  const lock = yield* Schema.decodeUnknownEffect(Lock)(
    yield* decodeYaml(lockText),
  );

  const pending = Object.keys(lock.workspaces[""].dependencies);
  const packages = new Map<string, { url: string; hash: string }>();

  while (pending.length > 0) {
    const name = pending.pop();

    if (name === undefined || packages.has(name)) {
      continue;
    }

    const entry = Object.hasOwn(lock.packages, name)
      ? lock.packages[name]
      : undefined;

    if (!entry) {
      return yield* new NixPackagingError({
        message: `Missing flat runtime dependency in bun.lock: ${name}`,
      });
    }

    if (Object.keys(lock.packages).some((key) => key.startsWith(`${name}/`))) {
      return yield* new NixPackagingError({
        message: `Nix runtime dependency needs nested version packaging: ${name}`,
      });
    }

    const [resolved, , metadata, hash] = entry;

    if (
      metadata.os ||
      metadata.cpu ||
      Object.keys(metadata.optionalDependencies).length > 0
    ) {
      return yield* new NixPackagingError({
        message: `Nix runtime dependency needs platform-specific packaging: ${name}`,
      });
    }

    const at = resolved.lastIndexOf("@");
    const packageName = resolved.slice(0, at);
    const version = resolved.slice(at + 1);
    packages.set(name, {
      url: `https://registry.npmjs.org/${packageName}/-/${posix.basename(packageName)}-${version}.tgz`,
      hash,
    });
    pending.push(...Object.keys(metadata.dependencies));
  }

  const manifest = {
    lockHash: createHash("sha256").update(lockText).digest("hex"),
    packages: Object.fromEntries(
      [...packages].sort(([a], [b]) => (a > b ? 1 : 0) - (a < b ? 1 : 0)),
    ),
  };

  const output = `${JSON.stringify(manifest, null, 2)}\n`;

  if (!argv.includes("--check")) {
    yield* fs.writeFileString(manifestPath, output);
  } else if (
    !(yield* fs.exists(manifestPath)) ||
    (yield* fs.readFileString(manifestPath)) !== output
  ) {
    return yield* new NixPackagingError({
      message: "Nix dependency manifest is stale; run bun run nix:deps.",
    });
  }
});

runMain(
  generate.pipe(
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
