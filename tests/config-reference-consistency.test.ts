import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config.ts";

test("validated configurations resolve every file, glob, target and condition reference", async () => {
  for (const glob of ["code", "missing", "constructor"]) {
    for (const files of ["source", "missing", "toString"]) {
      for (const target of ["function", "comment", "missing", "constructor"]) {
        for (const includeIf of ["active", undefined, "missing", "toString"]) {
          for (const exclude of [
            "exclude",
            undefined,
            "source",
            "constructor",
          ]) {
            const parsed = await Effect.runPromise(
              Effect.result(
                parseConfig(
                  JSON.stringify({
                    version: 2,
                    globs: {
                      code: ["src/**/*.ts"],
                      generated: ["generated/**"],
                    },
                    fileSets: {
                      source: { includeGlobs: [glob] },
                      exclude: { excludeGlobs: ["generated"] },
                    },
                    targets: {
                      function: {
                        language: "typescript",
                        query: "(function_declaration) @root",
                        root: "root",
                      },
                    },
                    conditions: {
                      active: {
                        language: "typescript",
                        query: "(function_declaration) @root",
                      },
                    },
                    sections: [
                      {
                        name: "ts",
                        language: "typescript",
                        files,
                        rules: [
                          {
                            id: "style",
                            target,
                            includeIf,
                            files: exclude,
                            score: "Is this useful?",
                          },
                        ],
                      },
                    ],
                  }),
                ),
              ),
            );

            const valid =
              glob === "code" &&
              files === "source" &&
              (target === "function" || target === "comment") &&
              (includeIf === undefined || includeIf === "active") &&
              (exclude === undefined || exclude === "exclude");

            expect(Result.isSuccess(parsed)).toBe(valid);

            if (Result.isSuccess(parsed)) {
              const section = parsed.success.sections[0];
              const rule = section?.rules[0];

              assert.ok(section && rule);
              expect(section.files.include).toEqual(["src/**/*.ts"]);
              expect(rule.files?.exclude).toEqual(
                exclude === "exclude" ? ["generated/**"] : undefined,
              );
              expect(rule.includeIf?.name).toBe(includeIf);
            }
          }
        }
      }
    }
  }
});
