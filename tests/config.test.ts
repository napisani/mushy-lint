import { decodeYaml } from "../src/text.ts";
import { Effect, Schema } from "effect";
import { CONFIG, runTest } from "./helpers.ts";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ConfigDocument,
  decodeClassificationConfig,
  decodeConfigDocument,
  loadConfig,
  parseConfig,
} from "../src/config.ts";

describe("config", () => {
  test(
    "examples use score strings and provider selection",
    runTest(function* () {
      const config = yield* loadConfig(
        join(import.meta.dir, "../examples/code-style.yaml"),
      );

      expect(config.classification.provider).toBe("typesafe");
      expect(config.sections[0]?.rules).toHaveLength(6);
      expect(config.sections[0]?.files.exclude).toContain("**/*.d.ts");

      const routed = yield* loadConfig(
        join(import.meta.dir, "../examples/functions.yaml"),
      );

      expect(routed.classification.provider).toBe("openrouter");
    }),
  );
  test(
    "defaults operational limits, not interpretation policy",
    runTest(function* () {
      const config = yield* parseConfig(CONFIG);
      expect(config.classification).toMatchObject({
        concurrency: 8,
        retries: 2,
      });
      expect(config.sections[0]?.rules[0]?.context).toEqual([]);
    }),
  );
  test(
    "rejects undefined targets and duplicate rule identifiers",
    runTest(function* () {
      expect(
        (yield* Effect.flip(
          parseConfig(CONFIG.replace("target: function", "target: missing")),
        )).message,
      ).toMatch(/undefined target/);
      expect(
        (yield* Effect.flip(
          parseConfig(CONFIG.replace("id: purpose", "id: catch")),
        )).message,
      ).toMatch(/unique/);
    }),
  );
  test(
    "rejects discarded threshold, criteria, and noul configuration",
    runTest(function* () {
      yield* Effect.flip(
        parseConfig(
          CONFIG.replace("id: catch", "id: catch\n        threshold: 0.9"),
        ),
      );
      yield* Effect.flip(
        parseConfig(CONFIG.replace("score: Does", "noul: Does")),
      );
      yield* Effect.flip(
        parseConfig(
          CONFIG.replace("score: Does", "criteria: {}\n        score: Does"),
        ),
      );
    }),
  );
  test(
    "rejects non-string questions, invalid concurrency, and arbitrary plugin modules",
    runTest(function* () {
      yield* Effect.flip(
        parseConfig(
          CONFIG.replace("score: Does `code` discard errors?", "score: 42"),
        ),
      );
      yield* Effect.flip(
        parseConfig(
          CONFIG.replace(
            "version: 2",
            "version: 2\nclassification: { concurrency: 0 }",
          ),
        ),
      );
      yield* Effect.flip(
        parseConfig(
          CONFIG.replace(
            "root: code",
            "extractor: ./arbitrary.ts\n    root: code",
          ),
        ),
      );
    }),
  );
  test(
    "rejects blank questions and eligibility queries without rewriting meaningful text",
    runTest(function* () {
      expect(
        (yield* Effect.flip(
          parseConfig(
            CONFIG.replace("score: Does `code` discard errors?", 'score: " "'),
          ),
        )).message,
      ).toMatch(/question/);
      yield* Effect.flip(
        parseConfig(
          CONFIG.replace("(try_statement handler: (catch_clause))", " "),
        ),
      );

      const config = yield* parseConfig(
        CONFIG.replace(
          "score: Does `code` discard errors?",
          'score: "  Exact question?  "',
        ),
      );

      expect(config.sections[0]?.rules[0]?.score).toBe("  Exact question?  ");
    }),
  );
  test(
    "resolves shared records once without YAML aliases",
    runTest(function* () {
      const config = yield* parseConfig(
        CONFIG.replace(
          "fileSets:",
          "globs:\n  generated: ['**/generated/**']\nfileSets:",
        ).replace(
          'exclude: ["src/skip/**"]',
          'exclude: ["src/skip/**"]\n    excludeGlobs: [generated]',
        ),
      );

      expect(config.sections[0]?.files.exclude).toEqual([
        "src/skip/**",
        "**/generated/**",
      ]);
      expect(config.sections[0]?.rules[0]?.includeIf?.query).toContain(
        "catch_clause",
      );
      expect(config.targets.function?.language).toBe("typescript");
    }),
  );
  test(
    "rejects old syntax, unknown records, and built-in target shadowing",
    runTest(function* () {
      yield* Effect.flip(
        parseConfig(CONFIG.replace("version: 2", "version: 1")),
      );
      expect(
        (yield* Effect.flip(
          parseConfig(CONFIG.replace("files: source", "files: missing")),
        )).message,
      ).toMatch(/undefined file set/);
      expect(
        (yield* Effect.flip(
          parseConfig(
            CONFIG.replace("includeIf: catches", "includeIf: missing"),
          ),
        )).message,
      ).toMatch(/undefined condition/);
      expect(
        (yield* Effect.flip(
          parseConfig(CONFIG.replace("function:\n", "comment:\n")),
        )).message,
      ).toMatch(/reserved/);
      expect(
        (yield* Effect.flip(
          parseConfig(
            CONFIG.replace(
              'exclude: ["src/skip/**"]',
              "excludeGlobs: [missing]",
            ),
          ),
        )).message,
      ).toMatch(/undefined globs/);
    }),
  );
  test(
    "requires included section files and exclude-only rule file sets",
    runTest(function* () {
      expect(
        (yield* Effect.flip(
          parseConfig(
            CONFIG.replace(
              'include: ["src/**/*.ts", "src/**/*.tsx"]',
              "include: []",
            ),
          ),
        )).message,
      ).toMatch(/at least one/);
      expect(
        (yield* Effect.flip(
          parseConfig(
            CONFIG.replace("id: catch", "id: catch\n        files: source"),
          ),
        )).message,
      ).toMatch(/only exclude/);
      yield* Effect.flip(
        parseConfig(CONFIG.replace("language: typescript", "language: python")),
      );
    }),
  );
  test(
    "decodes absent fields but rejects null and unknown nested fields",
    runTest(function* () {
      for (const invalid of [
        "classification: null",
        "classification: { model: null }",
        "classification: { unexpected: true }",
      ]) {
        yield* Effect.flip(
          parseConfig(CONFIG.replace("version: 2", `version: 2\n${invalid}`)),
        );
      }

      const encoded = yield* decodeYaml(CONFIG);
      const defaults = yield* decodeConfigDocument(encoded);
      const reencoded = yield* Schema.encodeEffect(ConfigDocument)(defaults);
      expect(reencoded.classification).toMatchObject({
        concurrency: 8,
        retries: 2,
      });
      expect(reencoded.sections[0]?.rules[0]?.includeIf).toBe("catches");
      expect(yield* decodeConfigDocument(reencoded)).toEqual(defaults);
    }),
  );
  test(
    "direct decoders reject misspelled classification fields",
    runTest(function* () {
      const typo = { maxQuestion: 5 };
      expect(() => decodeClassificationConfig(typo)).toThrow("maxQuestion");

      const document = yield* decodeYaml(
        CONFIG.replace(
          "version: 2",
          "version: 2\nclassification: { maxQuestion: 5 }",
        ),
      );

      const error = yield* Effect.flip(decodeConfigDocument(document));
      expect(error.message).toContain('["classification"]["maxQuestion"]');
    }),
  );
  test(
    "parses a whitespace-only block scalar followed by a less-indented sibling",
    runTest(function* () {
      const document = yield* decodeYaml("a:\n  x: |+\n      \n  y: 1\n");
      expect(document).toEqual({ a: { x: "\n", y: 1 } });
    }),
  );
  test(
    "malformed YAML diagnostics explain known errors without a source excerpt",
    runTest(function* () {
      const error = yield* Effect.flip(
        parseConfig("secret: fixture-secret\ninvalid: ["),
      );

      expect(error.message).toMatch(/Invalid YAML at/);
      expect(error.message).not.toContain("fixture-secret");

      const duplicate = yield* Effect.flip(
        parseConfig("version: 2 # fixture-secret\nversion: 2"),
      );

      expect(duplicate.message).toContain("duplicated mapping key");
      expect(duplicate.message).not.toContain("fixture-secret");
    }),
  );
  test(
    "rejects duplicate section names",
    runTest(function* () {
      const section = CONFIG.slice(CONFIG.indexOf("  - name:"));
      expect(
        (yield* Effect.flip(parseConfig(`${CONFIG}\n${section}`))).message,
      ).toMatch(/section names/);
    }),
  );
});
