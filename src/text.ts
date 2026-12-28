import { Effect, FileSystem, Schema } from "effect";
import { load, YAMLException } from "js-yaml";

class InvalidYaml extends Schema.TaggedError<InvalidYaml>()("InvalidYaml", {
  message: Schema.String,
}) {}

// Other parser reasons can contain input; only forward known fixed messages.
const yamlReasons = new Set([
  "duplicated mapping key",
  "bad indentation of a mapping entry",
  "end of the stream or a document separator is expected",
  "unexpected end of the stream within a flow collection",
  "unexpected end of the stream within a single quoted scalar",
  "unexpected end of the stream within a double quoted scalar",
]);

export const decodeYaml = Effect.fnUntraced(function* (text: string) {
  return yield* Effect.try({
    try: () => load(text),
    catch: (cause) => {
      if (!(cause instanceof YAMLException)) {
        throw cause;
      }

      const where = cause.mark
        ? ` at ${cause.mark.line + 1}:${cause.mark.column + 1}`
        : "";

      const reason = yamlReasons.has(cause.reason) ? `: ${cause.reason}` : "";

      return new InvalidYaml({ message: `Invalid YAML${where}${reason}.` });
    },
  });
});

export const readTextFile = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(path);
  const [first, second] = bytes.subarray(0, 2);

  // Bun's text reader accepts a UTF-16 BOM, but the platform FS defaults to UTF-8.
  if (first === 0xff && second === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes);
  }

  if (first === 0xfe && second === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes);
  }

  return new TextDecoder().decode(bytes);
});
