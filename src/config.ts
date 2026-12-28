import { Effect, Schema } from "effect";
import { decodeYaml, readTextFile } from "./text.ts";

const Name = Schema.String.check(
  Schema.isPattern(/\S/, { message: "name must not be blank" }),
);

const Patterns = Schema.Array(Name).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed([])),
);

const Language = Schema.Literal("typescript");

const QueryText = Schema.String.check(
  Schema.isPattern(/\S/, { message: "query must contain a pattern" }),
);

export const Target = Schema.Struct({
  root: Name,
  location: Schema.optionalKey(Name),
  query: QueryText,
});

const TargetDefinition = Target.mapFields((fields) => ({
  ...fields,
  language: Language,
}));

const Condition = Schema.Struct({ language: Language, query: QueryText });

const FileSet = Schema.Struct({
  include: Patterns,
  exclude: Patterns,
  includeGlobs: Patterns,
  excludeGlobs: Patterns,
});

export const Review = Schema.Struct({
  yesMeans: Schema.Literals(["desirable", "undesirable", "neutral"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("neutral")),
  ),
  policy: Patterns,
});

const RuleDefinition = Schema.Struct({
  id: Name,
  target: Name,
  score: Schema.String.check(
    Schema.isPattern(/\S/, { message: "score must contain a question" }),
  ),
  includeIf: Schema.optionalKey(Name),
  context: Patterns,
  files: Schema.optionalKey(Name),
  review: Review.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

const SectionDefinition = Schema.Struct({
  name: Name,
  language: Language,
  files: Name,
  rules: Schema.NonEmptyArray(RuleDefinition),
});

export const Parallelism = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 40 }),
);

export const ClassificationConfig = Schema.Struct({
  provider: Schema.Literals(["typesafe", "openrouter"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("typesafe")),
  ),
  model: Schema.NonEmptyString.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("jev-latest")),
  ),
  apiKeyEnv: Schema.optionalKey(Name),
  concurrency: Parallelism.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(8)),
  ),
  requestsPerSecond: Parallelism.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(40)),
  ),
  maxInputBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(256)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(64000)),
  ),
  maxQuestions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(64)),
  ),
  timeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(30000)),
  ),
  retries: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(2)),
  ),
});

const Document = Schema.Struct({
  version: Schema.Literal(2),
  classification: ClassificationConfig.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  maxPlanBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(256 * 1024 * 1024)),
  ),
  globs: Schema.Record(Name, Schema.Array(Name)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  fileSets: Schema.Record(Name, FileSet),
  targets: Schema.Record(Name, TargetDefinition).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  conditions: Schema.Record(Name, Condition).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  sections: Schema.NonEmptyArray(SectionDefinition),
});

function own<T>(
  entries: Readonly<Record<string, T>>,
  name: string,
): T | undefined {
  return Object.hasOwn(entries, name) ? entries[name] : undefined;
}

function undefinedGlobReferences(
  document: typeof Document.Type,
): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = [];

  for (const [name, files] of Object.entries(document.fileSets)) {
    for (const field of ["includeGlobs", "excludeGlobs"] as const) {
      for (const [index, ref] of files[field].entries()) {
        if (!Object.hasOwn(document.globs, ref)) {
          issues.push({
            path: ["fileSets", name, field, index],
            issue: `undefined globs: ${ref}`,
          });
        }
      }
    }
  }

  return issues;
}

export const ConfigDocument = Document.check(
  Schema.makeFilter((document) => {
    const issues: Schema.FilterIssue[] = [];

    function issue(path: (string | number)[], message: string): void {
      issues.push({ path, issue: message });
    }

    if (Object.hasOwn(document.targets, "comment")) {
      issue(["targets", "comment"], "comment is a reserved built-in target");
    }

    issues.push(...undefinedGlobReferences(document));
    const names = new Set<string>();

    for (const [index, section] of document.sections.entries()) {
      const path = ["sections", index];

      if (names.has(section.name)) {
        issue([...path, "name"], "section names must be unique");
      }

      names.add(section.name);
      const files = own(document.fileSets, section.files);

      if (!files) {
        issue([...path, "files"], `undefined file set: ${section.files}`);
      } else if (
        files.include.length === 0 &&
        !files.includeGlobs.some(
          (ref) => (own(document.globs, ref)?.length ?? 0) > 0,
        )
      ) {
        issue(
          [...path, "files"],
          "section file set must include at least one pattern",
        );
      }

      const ids = new Set<string>();

      for (const [ruleIndex, rule] of section.rules.entries()) {
        const rulePath = [...path, "rules", ruleIndex];

        if (ids.has(rule.id)) {
          issue(
            [...rulePath, "id"],
            "rule ids must be unique within a section",
          );
        }

        ids.add(rule.id);

        if (rule.target !== "comment" && !own(document.targets, rule.target)) {
          issue([...rulePath, "target"], `undefined target: ${rule.target}`);
        }

        if (
          rule.includeIf !== undefined &&
          !own(document.conditions, rule.includeIf)
        ) {
          issue(
            [...rulePath, "includeIf"],
            `undefined condition: ${rule.includeIf}`,
          );
        }

        if (rule.files !== undefined) {
          const exclusions = own(document.fileSets, rule.files);

          if (!exclusions) {
            issue([...rulePath, "files"], `undefined file set: ${rule.files}`);
          } else if (
            exclusions.include.length > 0 ||
            exclusions.includeGlobs.length > 0
          ) {
            issue(
              [...rulePath, "files"],
              "rule file sets may only exclude files",
            );
          }
        }
      }
    }

    return issues;
  }),
);

function resolved<T>(entries: Readonly<Record<string, T>>, name: string): T {
  const value = own(entries, name);

  if (value === undefined) {
    throw new Error(`Validated reference is missing: ${name}`);
  }

  return value;
}

function resolveConfig(document: typeof ConfigDocument.Type) {
  const fileSets = Object.fromEntries(
    Object.entries(document.fileSets).map(([name, files]) => [
      name,
      {
        include: [
          ...new Set([
            ...files.include,
            ...files.includeGlobs.flatMap((ref) =>
              resolved(document.globs, ref),
            ),
          ]),
        ],
        exclude: [
          ...new Set([
            ...files.exclude,
            ...files.excludeGlobs.flatMap((ref) =>
              resolved(document.globs, ref),
            ),
          ]),
        ],
      },
    ]),
  );

  return {
    version: document.version,
    classification: document.classification,
    maxPlanBytes: document.maxPlanBytes,
    targets: document.targets,
    sections: document.sections.map((section) => ({
      ...section,
      files: resolved(fileSets, section.files),
      rules: section.rules.map((rule) => ({
        ...rule,
        files:
          rule.files === undefined ? undefined : resolved(fileSets, rule.files),
        includeIf:
          rule.includeIf === undefined
            ? undefined
            : {
                name: rule.includeIf,
                query: resolved(document.conditions, rule.includeIf).query,
              },
      })),
    })),
  };
}

export type Config = ReturnType<typeof resolveConfig>;

export type Section = Config["sections"][number];

export type Rule = Section["rules"][number];

export type Target = typeof Target.Type;

export type ClassificationConfig = typeof ClassificationConfig.Type;

const strictDecoding = { errors: "all", onExcessProperty: "error" } as const;

/** Decode a v2 document before resolving references. */
export const decodeConfigDocument = Schema.decodeUnknownEffect(
  ConfigDocument,
  strictDecoding,
);

/** Decode classifier settings and apply defaults without accepting misspelled fields. */
export const decodeClassificationConfig = Schema.decodeUnknownSync(
  ClassificationConfig,
  strictDecoding,
);

export const parseConfig = Effect.fn("Config.parse")(function* (
  yamlText: string,
) {
  const yaml = yield* decodeYaml(yamlText);

  return resolveConfig(yield* decodeConfigDocument(yaml));
});

export const loadConfig = Effect.fn("Config.load")(function* (path: string) {
  return yield* parseConfig(yield* readTextFile(path));
});
