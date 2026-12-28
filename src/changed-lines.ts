/** Inclusive 1-based line range in the new version of a file. */
export interface LineRange {
  start: number;
  end: number;
}

export type ChangedLines = Map<string, LineRange[]>;

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const escapes = new Map([
  ["a", "\u0007"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);

function headerPath(field: string): string {
  const path = field.replace(/\t$/, "");

  if (!path.startsWith('"') || !path.endsWith('"')) {
    return path;
  }

  return path.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\./g, (escaped) => {
    if (escaped.length === 2) {
      return escapes.get(escaped.slice(1)) ?? escaped.slice(1);
    }

    const bytes = escaped
      .slice(1)
      .split("\\")
      .map((octal) => Number.parseInt(octal, 8));

    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      Uint8Array.from(bytes),
    );
  });
}

/** Parses `git diff -U0` output into the added/modified line ranges of each file. */
export function parseUnifiedDiff(diff: string): ChangedLines {
  const changed: ChangedLines = new Map();
  let ranges: LineRange[] | null = null;
  let hunkLines = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      ranges = null;
      hunkLines = 0;
      continue;
    }

    if (hunkLines > 0) {
      if (line.startsWith("+") || line.startsWith("-")) {
        hunkLines--;
      } else if (line.startsWith(" ") || line === "") {
        hunkLines -= 2;
      }

      continue;
    }

    if (line.startsWith("+++ ")) {
      const path = headerPath(line.slice(4));
      ranges = path === "/dev/null" ? null : [];

      if (ranges) {
        changed.set(path.replace(/^b\//, ""), ranges);
      }

      continue;
    }

    const hunk = HUNK.exec(line);

    if (!hunk || !ranges) {
      continue;
    }

    const start = Number(hunk[2]);
    const count = Number(hunk[3] ?? 1);
    hunkLines = Number(hunk[1] ?? 1) + count;

    // A zero count is a pure deletion; nothing in the new file changed.
    if (count > 0) {
      ranges.push({ start, end: start + count - 1 });
    }
  }

  return changed;
}

export function overlaps(
  ranges: LineRange[],
  start: number,
  end: number,
): boolean {
  return ranges.some((r) => r.start <= end && start <= r.end);
}
