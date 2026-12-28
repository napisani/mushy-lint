import { overlaps, parseUnifiedDiff } from "../src/changed-lines.ts";

type Path = "src/simple.ts" | "src/with space.ts" | 'src/with"quote.ts';

type Edit = "addition" | "replacement" | "deletion";

let path: Path = "src/simple.ts";
let edit: Edit = "addition";

export function change(file: Path, operation: Edit) {
  path = file;
  edit = operation;
}

const headers: Record<Path, string> = {
  "src/simple.ts": "+++ b/src/simple.ts",
  "src/with space.ts": "+++ b/src/with space.ts\t",
  'src/with"quote.ts': '+++ "b/src/with\\"quote.ts"',
};

const hunks: Record<Edit, string> = {
  addition: "@@ -1,0 +2 @@\n+new value",
  replacement: "@@ -2 +2 @@\n-old value\n++++ not a header",
  deletion: "@@ -2 +1,0 @@\n-old value",
};

export function rangesUseTheActualFilenameAndNewSide(): boolean {
  const diff = ["diff --git a/f b/f", headers[path], hunks[edit]].join("\n");
  const result = parseUnifiedDiff(diff);
  const ranges = result.get(path);

  return (
    result.size === 1 &&
    ranges !== undefined &&
    overlaps(ranges, 2, 2) === (edit !== "deletion") &&
    !overlaps(ranges, 1, 1) &&
    !overlaps(ranges, 3, 3)
  );
}
