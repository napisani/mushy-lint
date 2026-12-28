import {
  Config,
  ConfigProvider,
  Effect,
  Option,
  Redacted,
  Schema,
} from "effect";
import { parseEnv } from "node:util";
import type { ClassificationConfig } from "./config.ts";
import { readTextFile } from "./text.ts";

export class CredentialError extends Schema.TaggedError<CredentialError>()(
  "CredentialError",
  { message: Schema.String },
) {}

export const classificationCredential = Effect.fn("Classification.credential")(
  function* (input: { config: ClassificationConfig; file?: string }) {
    const name =
      input.config.apiKeyEnv ??
      (input.config.provider === "openrouter"
        ? "OPENROUTER_API_KEY"
        : "TYPESAFE_API_KEY");

    const credential = Config.option(Config.Redacted(name));

    const environment = yield* credential.pipe(
      Effect.mapError(
        () =>
          new CredentialError({
            message: `Unable to read classification credential: ${name}`,
          }),
      ),
    );

    if (Option.isSome(environment)) {
      return environment.value;
    }

    if (input.file !== undefined) {
      const text = yield* readTextFile(input.file).pipe(
        Effect.mapError(
          () =>
            new CredentialError({
              message: `Unable to read credential file: ${input.file}`,
            }),
        ),
      );

      // Node's dotenv parser preserves literal expansions and quoted multiline values.
      const values = yield* Effect.try({
        try: () => parseEnv(text),
        catch: () =>
          new CredentialError({
            message: `Unable to parse credential file: ${input.file}`,
          }),
      });

      const value = Object.hasOwn(values, name) ? values[name] : undefined;

      if (value) {
        return Redacted.make(value);
      }
    }

    return yield* new CredentialError({
      message: `Missing classification credential: ${name}`,
    });
  },
);

export const processEnvironment = ConfigProvider.layer(
  ConfigProvider.make(([name, ...rest]) =>
    Effect.sync(() => {
      const value =
        name !== undefined &&
        rest.length === 0 &&
        Object.hasOwn(process.env, name)
          ? process.env[name]
          : undefined;

      return value ? ConfigProvider.makeValue(value) : undefined;
    }),
  ),
);
