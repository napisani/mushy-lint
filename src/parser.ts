import { Effect, Schema } from "effect";
import {
  Language,
  LANGUAGE_VERSION,
  MIN_COMPATIBLE_VERSION,
  Parser,
} from "web-tree-sitter";
import tsxWasm from "../grammars/typescript/tsx.wasm" with { type: "file" };
import typescriptWasm from "../grammars/typescript/typescript.wasm" with { type: "file" };
import coreWasm from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };

const TYPESCRIPT_EXTENSIONS = [".ts", ".mts", ".cts"];

export class GrammarError extends Schema.TaggedError<GrammarError>()(
  "GrammarError",
  { message: Schema.String },
) {}

const loadLanguage = Effect.fnUntraced(function* (
  path: string,
  variant: string,
) {
  // Bun.file reads bytes embedded in the executable as well as disk files.
  const bytes = yield* Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () =>
      new GrammarError({ message: "Unable to read embedded grammar." }),
  });

  const language = yield* Effect.tryPromise({
    try: () => Language.load(bytes),
    catch: () =>
      new GrammarError({
        message: `Unable to load embedded ${variant} grammar.`,
      }),
  });

  return language;
});

export const createSourceParser = Effect.fn("Source.parser")(function* () {
  // The WASM runtime also lives in Bun's embedded file table.
  const core = yield* Effect.tryPromise({
    try: () => Bun.file(coreWasm).bytes(),
    catch: () =>
      new GrammarError({
        message: "Unable to read embedded tree-sitter runtime.",
      }),
  });

  yield* Effect.tryPromise({
    try: () => Parser.init({ wasmBinary: core }),
    catch: () =>
      new GrammarError({ message: "Unable to initialize tree-sitter." }),
  });
  const typescript = yield* loadLanguage(typescriptWasm, "TypeScript");
  const tsx = yield* loadLanguage(tsxWasm, "TSX");

  const parser = yield* Effect.acquireRelease(
    Effect.sync(() => new Parser()),
    (resource) => Effect.sync(() => resource.delete()),
  );

  const parse = Effect.fnUntraced(function* (input: {
    file: string;
    source: string;
  }) {
    const isTsx = input.file.endsWith(".tsx");

    if (
      !isTsx &&
      !TYPESCRIPT_EXTENSIONS.some((ext) => input.file.endsWith(ext))
    ) {
      return null;
    }

    const grammar = isTsx ? tsx : typescript;

    if (
      grammar.abiVersion < MIN_COMPATIBLE_VERSION ||
      grammar.abiVersion > LANGUAGE_VERSION
    ) {
      return yield* new GrammarError({
        message: `Unsupported ${isTsx ? "TSX" : "TypeScript"} grammar ABI: ${grammar.abiVersion}.`,
      });
    }

    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        parser.setLanguage(grammar);

        return parser.parse(input.source);
      }),
      (tree) => Effect.sync(() => tree?.delete()),
    );
  });

  return { parse };
});

export type SourceParser = Effect.Success<
  ReturnType<typeof createSourceParser>
>;
