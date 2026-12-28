import { Effect } from "effect";
import {
  decodeJson,
  readText,
  runTest,
  suiteDirectory,
  writeText,
} from "./helpers.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ClassificationConfig,
  ConfigDocument,
  decodeClassificationConfig,
  parseConfig,
} from "../src/config.ts";
import { planAnalysis } from "../src/check.ts";
import { EvidenceState } from "../src/model.ts";
import { ruleCoverage } from "../src/report.ts";

let readme: string;
let fullYaml: string;
let yamlBlocks: string[];
let snippets: string[];
const directory = suiteDirectory("mushy-readme-");
let cwd: string;

beforeAll(
  runTest(function* () {
    cwd = yield* directory.create;
    readme = yield* readText(new URL("../README.md", import.meta.url));
    fullYaml = yield* readText(
      new URL("../examples/full.yaml", import.meta.url),
    );
    yamlBlocks = [
      ...readme.matchAll(/```yaml\n(version: 2\n[\s\S]*?)\n```/g),
    ].map((match) => match[1] ?? "");
    snippets = [...readme.matchAll(/```ts\n([\s\S]*?)\n```/g)].map(
      (match) => match[1] ?? "",
    );
  }),
);

afterAll(
  runTest(function* () {
    yield* directory.close;
  }),
);

function documentedFields(heading: string): string[] {
  const start = readme.indexOf(`### ${heading}\n`);

  if (start < 0) {
    throw new Error(`Missing reference heading: ${heading}`);
  }

  const end = readme.indexOf("\n### ", start + 1);

  return [
    ...readme
      .slice(start, end < 0 ? undefined : end)
      .matchAll(/^\| `([^`]+)` \|/gm),
  ]
    .map((match) => match[1] ?? "")
    .sort();
}

test(
  "README embeds valid complete configurations and the exact downloadable preset",
  runTest(function* () {
    expect(yamlBlocks).toHaveLength(2);
    expect(yamlBlocks[1]?.trim()).toBe(fullYaml.trim());

    for (const yaml of yamlBlocks) {
      expect((yield* parseConfig(yaml)).version).toBe(2);
    }

    const full = yield* parseConfig(fullYaml);
    expect(full.sections.flatMap((section) => section.rules)).toHaveLength(8);
    expect(full.classification).toEqual({
      ...decodeClassificationConfig({}),
      provider: "openrouter",
      model: "typesafe/jev-1.13",
      apiKeyEnv: "OPENROUTER_API_KEY",
    });
  }),
);

test("README reference and full example cover every supported configuration field", () => {
  const document = ConfigDocument.fields;
  const section = document.sections.value.fields;
  const rule = section.rules.value.fields;

  const expected = [
    ["Document", Object.keys(document)],
    ["classification", Object.keys(ClassificationConfig.fields)],
    ["fileSets", Object.keys(document.fileSets.value.fields)],
    ["targets", Object.keys(document.targets.to.value.fields)],
    ["conditions", Object.keys(document.conditions.to.value.fields)],
    ["sections", Object.keys(section)],
    ["rules", Object.keys(rule)],
    ["review", Object.keys(rule.review.to.fields)],
  ] satisfies [string, string[]][];

  const exampleKeys = new Set(
    [...fullYaml.matchAll(/^\s*(?:-\s+)?(\w+):/gm)].map((match) => match[1]),
  );

  for (const [heading, fields] of expected) {
    expect(documentedFields(heading)).toEqual(fields.sort());
    expect(fields.every((field) => exampleKeys.has(field))).toBe(true);
  }
});

test(
  "README operational defaults match the runtime schema",
  runTest(function* () {
    const table =
      readme.split("### classification\n")[1]?.split("\n### ")[0] ?? "";

    const rows = [
      ...table.matchAll(/^\| `([^`]+)` \| [^\n]+? \| `([^`]+)` \|$/gm),
    ];

    const defaults = decodeClassificationConfig({});
    expect(rows).toHaveLength(Object.keys(defaults).length);

    for (const row of rows) {
      expect(
        Object.entries(defaults)
          .find(([field]) => field === row[1])?.[1]
          ?.toString(),
      ).toBe(row[2]);
    }

    const maxPlanBytes = (yield* parseConfig(yamlBlocks[0] ?? "")).maxPlanBytes;
    expect((yield* parseConfig(fullYaml)).maxPlanBytes).toBe(maxPlanBytes);
    expect(readme).toContain(
      `| \`maxPlanBytes\` | Integer at least \`1\`; retained plan bytes | \`${maxPlanBytes}\` |`,
    );
  }),
);

test(
  "quick-start captured state matches real comment extraction",
  runTest(function* () {
    const config = yield* parseConfig(yamlBlocks[0] ?? "");
    const source = snippets[0];

    if (source === undefined) {
      throw new Error("Missing quick-start source example");
    }

    yield* writeText(join(cwd, "src/name.ts"), source);
    const plan = yield* planAnalysis({ config, cwd, files: ["src/name.ts"] });
    const jsonBlock = /```json\n([\s\S]*?)\n```/.exec(readme);
    const expected = yield* decodeJson(EvidenceState)(jsonBlock?.[1] ?? "null");
    expect(plan.issues).toEqual([]);
    expect(plan.results).toEqual([]);
    expect(plan.evaluations).toHaveLength(1);
    expect(plan.evaluations[0]?.state).toEqual(expected);
  }),
);

for (const extension of ["ts", "tsx"]) {
  test(
    `full README preset extracts all eight rules from actual ${extension} examples`,
    runTest(function* () {
      const variants = `function* enumerate() { yield 1; }
const transform = function (value: string) { return value.trim(); };
const count = () => 1;
const generate = function* () { yield 1; };
class Store {
  constructor() {}
  save() { try { store.write(); } catch { return { ok: false }; } }
  #load() { return store.read(); }
}
`;

      const source =
        snippets.join("\n") +
        "\n" +
        variants +
        (extension === "tsx" ? "\nconst Header = () => <h1>Ready</h1>;" : "");

      const files = [
        `src/review.${extension}`,
        `src/review.test.${extension}`,
        `tests/e2e/review.spec.${extension}`,
      ];

      yield* Effect.forEach(files, (file) =>
        writeText(join(cwd, file), source),
      );

      const plan = yield* planAnalysis({
        config: yield* parseConfig(fullYaml),
        cwd,
        files,
      });

      expect(plan.issues).toEqual([]);
      expect(plan.results).toEqual([]);
      expect(ruleCoverage(plan).every((rule) => rule.eligible > 0)).toBe(true);
      expect(ruleCoverage(plan)).toHaveLength(8);

      const naming = plan.evaluations.filter(
        (evaluation) => evaluation.rule === "naming.describes-operation",
      );

      expect(
        naming.some(
          (evaluation) => evaluation.state.name?.[0] === "constructor",
        ),
      ).toBe(false);
      expect(
        naming.some((evaluation) => evaluation.state.name?.[0] === "generate"),
      ).toBe(true);
      expect(
        naming.every(
          (evaluation) =>
            source.slice(
              evaluation.location.startIndex,
              evaluation.location.endIndex,
            ) === evaluation.state.name?.[0],
        ),
      ).toBe(true);
      expect(
        plan.evaluations
          .filter((evaluation) => evaluation.rule === "errors.hides-failure")
          .every((evaluation) => evaluation.state.code?.[0]?.includes("catch")),
      ).toBe(true);
      expect(
        plan.evaluations.some(
          (evaluation) =>
            evaluation.rule === "e2e.sleeps-for-state" &&
            evaluation.state.code?.[0]?.includes("waitForTimeout"),
        ),
      ).toBe(true);
      expect(
        plan.evaluations
          .filter((evaluation) => evaluation.rule === "logging.omits-context")
          .every((evaluation) =>
            evaluation.state.code?.[0]?.includes("invoiceId"),
          ),
      ).toBe(true);
      expect(
        plan.evaluations.some(
          (evaluation) =>
            evaluation.rule === "errors.hides-failure" &&
            evaluation.location.file.includes(".test."),
        ),
      ).toBe(false);
    }),
  );
}
