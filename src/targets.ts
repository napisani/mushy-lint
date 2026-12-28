import { Effect, Schema, Scope } from "effect";
import {
  CaptureQuantifier,
  type Language,
  type Node,
  Query,
  type Tree,
} from "web-tree-sitter";
import type { Target } from "./config.ts";
import type { EvidenceState, Failure, SourceLocation } from "./model.ts";
import { commentTargets } from "./targets/comment.ts";

export interface ExtractedTarget {
  root: Node | null;
  location: SourceLocation;
  state: EvidenceState;
  evidence: Node[];
  failure?: Failure;
}

export function sourceLocation(
  file: string,
  first: Node,
  last = first,
): SourceLocation {
  return {
    file,
    startLine: first.startPosition.row + 1,
    endLine: last.endPosition.row + 1,
    startColumn: first.startPosition.column + 1,
    endColumn: last.endPosition.column + 1,
    startIndex: first.startIndex,
    endIndex: last.endIndex,
  };
}

function invalidSyntax(node: Node): boolean {
  if (node.hasError || node.isError || node.isMissing) {
    return true;
  }

  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.isError || parent.isMissing) {
      return true;
    }
  }

  return false;
}

const requiredCapture = Effect.fnUntraced(function* (
  query: Query,
  name: string,
) {
  const index = query.captureIndexForName(name);

  if (index < 0 || !query.captureNames.includes(name)) {
    return yield* new QueryFailure({ message: `missing capture @${name}` });
  }

  for (const quantifiers of query.captureQuantifiers) {
    if (quantifiers[index] !== CaptureQuantifier.One) {
      return yield* new QueryFailure({
        message: `@${name} must capture exactly one node in every pattern`,
      });
    }
  }
});

class QueryFailure extends Schema.TaggedError<QueryFailure>()("QueryFailure", {
  message: Schema.String,
}) {}

export const createTargetExtractor = Effect.fnUntraced(function* () {
  const scope = yield* Scope.Scope;
  const queries = new Map<Language, Map<string, Query>>();

  const queryFor = Effect.fnUntraced(function* (tree: Tree, source: string) {
    let cache = queries.get(tree.language);

    if (!cache) {
      cache = new Map();
      queries.set(tree.language, cache);
    }

    let query = cache.get(source);

    if (!query) {
      query = yield* Effect.try({
        try: () => new Query(tree.language, source),
        catch: (cause) => {
          if (
            cause instanceof Error &&
            (cause.name === "QueryError" ||
              /predicate|regular expression/i.test(cause.message))
          ) {
            return new QueryFailure({ message: cause.message });
          }

          throw cause;
        },
      });

      const propertyPredicates = [
        ...query.assertedProperties,
        ...query.refutedProperties,
      ];

      if (
        query.predicates.some((predicates) => predicates.length > 0) ||
        propertyPredicates.some(
          (properties) =>
            properties !== undefined && Object.keys(properties).length > 0,
        )
      ) {
        query.delete();

        return yield* new QueryFailure({
          message: "unsupported tree-sitter predicate",
        });
      }

      const acquired = query;
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => acquired.delete()),
      );
      cache.set(source, query);
    }

    return query;
  }, Effect.uninterruptible);

  const matchQuery = Effect.fnUntraced(function* (query: Query, root: Node) {
    const matches = query.matches(root);

    if (query.didExceedMatchLimit()) {
      return yield* new QueryFailure({
        message:
          "tree-sitter query match limit exceeded; extraction is incomplete",
      });
    }

    return matches;
  });

  const qualifies = Effect.fnUntraced(function* (
    tree: Tree,
    root: Node,
    condition: string,
  ) {
    const matches = yield* matchQuery(yield* queryFor(tree, condition), root);

    return matches.length > 0;
  });

  const extract = Effect.fnUntraced(function* (
    file: string,
    tree: Tree,
    definition?: Target,
  ): Effect.fn.Return<ExtractedTarget[], QueryFailure> {
    if (!definition) {
      return commentTargets({ file, tree }).map((target) => {
        const first = target.nodes[0];

        if (!first) {
          throw new Error("comment target has no source node");
        }

        let failure: Failure | undefined;

        if (target.parseError) {
          failure = {
            reason: "parse_error",
            message: "Comment evidence overlaps invalid syntax.",
          };
        } else if (target.root === null) {
          failure = {
            reason: "extraction_failed",
            message: "Comment has no attached construct.",
          };
        }

        return {
          root: target.root,
          location: sourceLocation(
            file,
            first,
            target.nodes[target.nodes.length - 1] ?? first,
          ),
          state: {
            comment: [target.comment],
            code: target.code === null ? [] : [target.code],
          },
          evidence: [...target.nodes, ...(target.root ? [target.root] : [])],
          failure,
        };
      });
    }

    const query = yield* queryFor(tree, definition.query);
    yield* requiredCapture(query, definition.root);
    yield* requiredCapture(query, definition.location ?? definition.root);
    const instances: ExtractedTarget[] = [];
    const seen = new Set<string>();

    for (const match of yield* matchQuery(query, tree.rootNode)) {
      const roots = match.captures.filter(
        (capture) => capture.name === definition.root,
      );

      const locations = match.captures.filter(
        (capture) => capture.name === (definition.location ?? definition.root),
      );

      const root = roots[0]?.node;
      const location = locations[0]?.node;

      if (roots.length !== 1 || locations.length !== 1 || !root || !location) {
        return yield* new QueryFailure({
          message: "root and location must each capture exactly one node",
        });
      }

      // Preserve reserved-key projection without removing the capture from matching or deduplication.
      const values = new Map(
        query.captureNames
          .filter((name) => name !== "__proto__")
          .map((name) => [name, new Array<string>()]),
      );

      const ordered = [...match.captures].sort(
        (a, b) =>
          a.node.startIndex - b.node.startIndex ||
          a.node.endIndex - b.node.endIndex ||
          a.name.localeCompare(b.name),
      );

      for (const capture of ordered) {
        values.get(capture.name)?.push(capture.node.text);
      }

      const state = Object.fromEntries(values);

      const identity = JSON.stringify(
        ordered.map(({ name, node }) => [name, node.startIndex, node.endIndex]),
      );

      if (seen.has(identity)) {
        continue;
      }

      seen.add(identity);
      instances.push({
        root,
        location: sourceLocation(file, location),
        state,
        evidence: ordered.map((capture) => capture.node),
        failure: ordered.some(({ node }) => invalidSyntax(node))
          ? {
              reason: "parse_error",
              message: "Captured evidence overlaps invalid syntax.",
            }
          : undefined,
      });
    }

    return instances;
  });

  return { qualifies, extract };
});

export type TargetExtractor = Effect.Success<
  ReturnType<typeof createTargetExtractor>
>;
