import { beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { join } from "node:path";
import { createSourceParser } from "../src/parser.ts";
import { type CommentTarget, commentTargets } from "../src/targets/comment.ts";
import { readText, runTest } from "./helpers.ts";

const extract = Effect.fnUntraced(function* (file: string, source: string) {
  const parser = yield* createSourceParser();
  const tree = yield* parser.parse({ file, source });

  if (!tree) {
    return yield* Effect.die("fixture did not parse");
  }

  return commentTargets({ file, tree }).map(
    ({ root, nodes: _nodes, ...target }) => ({
      ...target,
      attached: root !== null,
    }),
  );
}, Effect.scoped);

let targets: Omit<CommentTarget, "root" | "nodes">[];

beforeAll(
  runTest(function* () {
    const file = "comments.tsx";
    const source = yield* readText(join(import.meta.dir, "fixtures", file));
    targets = yield* extract(file, source);
  }),
);

function targetAt(line: number) {
  return targets.find((t) => t.startLine === line);
}

describe("commentTargets", () => {
  test("attaches a doc comment to the declaration it documents", () => {
    const doc = targetAt(3);
    expect(doc?.style).toBe("doc");
    expect(doc?.comment).toBe(
      "Fetches loans for the current user.\n@param userId - owner of the loans",
    );
    expect(doc?.code).toStartWith("export async function fetchLoans");
  });

  test("groups adjacent line comments into one unit", () => {
    const run = targetAt(12);
    expect(run?.endLine).toBe(13);
    expect(run?.comment).toBe(
      "Postgres caps bind parameters at 65535,\nso chunk the ids.",
    );
    expect(run?.code).toStartWith("for (const id of ids)");
  });

  test("keeps separate runs apart", () => {
    expect(targetAt(8)?.comment).toBe(
      "Loop over the loans and collect their ids",
    );
    expect(targetAt(8)?.code).toBe("const ids: string[] = [];");
  });

  test("drops tool directives", () => {
    expect(targets.some((t) => t.comment.startsWith("eslint-disable"))).toBe(
      false,
    );
  });

  test("a trailing comment annotates the code on its own line", () => {
    expect(targetAt(17)?.code).toBe("const total = ids.length;");
  });

  test(
    "does not merge trailing comments with the next construct's comments",
    runTest(function* () {
      const extracted = yield* extract(
        "trailing.ts",
        "const x = 1; // x reason\n// y reason\nconst y = 2;",
      );

      expect(extracted.map((target) => [target.comment, target.code])).toEqual([
        ["x reason", "const x = 1;"],
        ["y reason", "const y = 2;"],
      ]);
    }),
  );

  test("strips block comment delimiters", () => {
    expect(targetAt(23)).toMatchObject({
      style: "block",
      comment: "runs after paint",
    });
  });

  test("retains invalid evidence for an explicit not-evaluated result", () => {
    expect(
      targets.find((t) => t.comment.includes("keeps the real client"))
        ?.parseError,
    ).toBe(true);
  });

  test(
    "captures whole classes, functions, if statements, and standalone blocks",
    runTest(function* () {
      for (const construct of [
        `class Store {\n${"  method() {}\n".repeat(30)}}`,
        `function load() {\n${"  work();\n".repeat(30)}}`,
        `if (ready) {\n${"  work();\n".repeat(30)}} else { stop(); }`,
        `{\n${"  work();\n".repeat(30)}}`,
      ]) {
        const targets = yield* extract("whole.ts", `// reason\n${construct}`);
        expect(targets[0]?.code).toBe(construct);
      }
    }),
  );

  test(
    "end-of-body comments capture the nearest complete enclosing operation",
    runTest(function* () {
      const examples = [
        {
          source:
            "function load() { work();\n// remote operation is best effort\n}",
          code: "function load() { work();\n// remote operation is best effort\n}",
        },
        {
          source:
            "client.wait().catch(() => {\n// the optional widget may never appear\n});",
          code: "client.wait().catch(() => {\n// the optional widget may never appear\n})",
        },
        {
          source:
            "try { send(); } catch (error) {\n// optional delivery must not block saving\n}",
          code: "try { send(); } catch (error) {\n// optional delivery must not block saving\n}",
        },
        {
          source: "if (ready) {\n// handled by the existing subscription\n}",
          code: "if (ready) {\n// handled by the existing subscription\n}",
        },
        {
          source:
            "class Store { load() {\n// the external adapter owns persistence\n} }",
          code: "load() {\n// the external adapter owns persistence\n}",
        },
        {
          source: "{\n// kept empty for the debugger\n}",
          code: "{\n// kept empty for the debugger\n}",
        },
      ];

      for (const example of examples) {
        const targets = yield* extract("enclosing.ts", example.source);
        expect(targets[0]?.code).toBe(example.code);
        expect(targets[0]?.parseError).toBe(false);
      }
    }),
  );
  test(
    "module-orphan comments remain explicit rather than capturing the whole module",
    runTest(function* () {
      const targets = yield* extract(
        "orphan.ts",
        "const unrelated = 1;\n// no attached construct",
      );

      expect(targets[0]?.attached).toBe(false);
    }),
  );
  test(
    "handles declaration files and rejects unsupported extensions",
    runTest(function* () {
      const parser = yield* createSourceParser();

      const declarations = yield* parser.parse({
        file: "types.d.ts",
        source: "declare const ready: boolean;",
      });

      expect(declarations?.rootNode.hasError).toBe(false);
      expect(yield* parser.parse({ file: "README.md", source: "" })).toBeNull();
    }),
  );
});
