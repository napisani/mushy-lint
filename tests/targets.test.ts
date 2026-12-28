import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Target } from "../src/config.ts";
import { createSourceParser } from "../src/parser.ts";
import { createTargetExtractor } from "../src/targets.ts";
import { runTest } from "./helpers.ts";

const extract = Effect.fnUntraced(function* (
  source: string,
  definition?: Target,
  condition?: string,
) {
  const parser = yield* createSourceParser();
  const file = "fixture.tsx";
  const tree = yield* parser.parse({ file, source });

  if (!tree) {
    return yield* Effect.die("fixture did not parse");
  }

  const extractor = yield* createTargetExtractor();
  const targets = yield* extractor.extract(file, tree, definition);

  return yield* Effect.forEach(targets, (target) =>
    Effect.gen(function* () {
      const qualifies = condition
        ? target.root !== null &&
          (yield* extractor.qualifies(tree, target.root, condition))
        : true;

      return {
        state: target.state,
        location: target.location,
        failure: target.failure,
        root: target.root?.text ?? null,
        qualifies,
      };
    }),
  );
}, Effect.scoped);

describe("query-defined targets", () => {
  test(
    "unattached comments do not fabricate an eligibility root",
    runTest(function* () {
      const result = yield* extract("// no construct");
      expect(result[0]).toMatchObject({
        root: null,
        state: { comment: ["no construct"], code: [] },
        failure: { reason: "extraction_failed" },
      });
    }),
  );
  test(
    "repeated captures are lists within one match",
    runTest(function* () {
      const result = yield* extract("a + b", {
        root: "code",
        query:
          "(binary_expression left: (identifier) @operand right: (identifier) @operand) @code",
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.state).toEqual({
        code: ["a + b"],
        operand: ["a", "b"],
      });
    }),
  );
  test(
    "absent optional captures are empty lists, not missing fields",
    runTest(function* () {
      const result = yield* extract(
        "function load() {}\nconst save = () => {};",
        {
          root: "code",
          query:
            "(function_declaration name: (identifier) @name) @code\n(arrow_function) @code",
        },
      );

      expect(result[0]?.state.name).toEqual(["load"]);
      expect(result[1]?.state.name).toEqual([]);
    }),
  );
  test(
    "separate matches remain separate instances, identical alternative matches collapse",
    runTest(function* () {
      const result = yield* extract("function a() {}\nfunction b() {}", {
        root: "code",
        query: "(function_declaration) @code\n(function_declaration) @code",
      });

      expect(result).toHaveLength(2);
    }),
  );
  test(
    "reporting location is independent of includeIf and complete state",
    runTest(function* () {
      const source =
        "function loanSummary() { try { send(); } catch { log(); } }";

      const result = yield* extract(
        source,
        {
          root: "code",
          location: "name",
          query: "(function_declaration name: (identifier) @name) @code",
        },
        "(catch_clause)",
      );

      expect(result[0]?.qualifies).toBe(true);
      expect(result[0]?.location.startColumn).toBe(10);
      expect(result[0]?.location.endColumn).toBe(21);
      expect(result[0]?.state.code).toEqual([source]);
      expect(result[0]?.state).not.toHaveProperty("catch");
    }),
  );
  test(
    "root can be a body and sibling evidence remains available",
    runTest(function* () {
      const result = yield* extract("function load() { work(); }", {
        root: "body",
        query:
          "(function_declaration name: (identifier) @name body: (statement_block) @body)",
      });

      expect(result[0]?.state).toEqual({
        name: ["load"],
        body: ["{ work(); }"],
      });
      expect(result[0]?.location.startColumn).toBe(17);
    }),
  );
  test(
    "eligibility inspects nested classes and function bodies without ownership exclusions",
    runTest(function* () {
      const result = yield* extract(
        "class Store { load() { return () => { try { read(); } catch { recover(); } }; } }",
        { root: "class", query: "(class_declaration) @class" },
        "(catch_clause)",
      );

      expect(result[0]?.qualifies).toBe(true);
    }),
  );
  test(
    "multiple catches do not multiply the target",
    runTest(function* () {
      const result = yield* extract(
        "function load() { try { one(); } catch {} try { two(); } catch {} }",
        {
          root: "code",
          query: "(function_declaration) @code",
        },
        "(catch_clause)",
      );

      expect(result).toHaveLength(1);
      expect(result[0]?.qualifies).toBe(true);
    }),
  );
  test(
    "a comment capture can sit outside its root",
    runTest(function* () {
      const result = yield* extract("// why\nclass Store {}", {
        root: "code",
        location: "comment",
        query: "((comment) @comment . (_) @code)",
      });

      expect(result[0]?.state).toEqual({
        comment: ["// why"],
        code: ["class Store {}"],
      });
      expect(result[0]?.location.startLine).toBe(1);
    }),
  );
  test(
    "repeated roots and repeated locations are rejected",
    runTest(function* () {
      const query =
        "(binary_expression left: (identifier) @operand right: (identifier) @operand) @code";

      expect(
        (yield* Effect.flip(extract("a + b", { root: "operand", query })))
          .message,
      ).toMatch(/exactly one/);
      expect(
        (yield* Effect.flip(
          extract("a + b", { root: "code", location: "operand", query }),
        )).message,
      ).toMatch(/exactly one/);
    }),
  );
  test(
    "unsupported predicates cannot silently act as true",
    runTest(function* () {
      expect(
        (yield* Effect.flip(
          extract("function load() {}", {
            root: "code",
            query: "((function_declaration) @code (#custom? @code))",
          }),
        )).message,
      ).toMatch(/unsupported/);
      expect(
        (yield* Effect.flip(
          extract("function load() {}", {
            root: "code",
            query: '((function_declaration) @code (#is? "local"))',
          }),
        )).message,
      ).toMatch(/unsupported/);
    }),
  );
  test(
    "missing syntax is not eligible for classification",
    runTest(function* () {
      const result = yield* extract("function missing() {", {
        root: "code",
        query: '(MISSING "}") @code',
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.failure?.reason).toBe("parse_error");
    }),
  );
  test(
    "Unicode source captures remain intact",
    runTest(function* () {
      const source = "function résumé() { return '🍎'; }";

      const result = yield* extract(source, {
        root: "code",
        location: "name",
        query: "(function_declaration name: (identifier) @name) @code",
      });

      expect(result[0]?.state).toEqual({ code: [source], name: ["résumé"] });
    }),
  );
});
