export function selectByCoverage(
  ranked: string[],
  coverage: ReadonlyMap<string, ReadonlySet<string>>,
  rules: Iterable<string>,
  count: number,
): string[] {
  const uncovered = new Set(rules);
  const selected = new Set<string>();

  while (selected.size < count && selected.size < ranked.length) {
    let best: string | undefined;
    let largest = -1;

    for (const file of ranked) {
      if (selected.has(file)) {
        continue;
      }

      const size = [...(coverage.get(file) ?? [])].filter((rule) =>
        uncovered.has(rule),
      ).length;

      if (size > largest) {
        best = file;
        largest = size;
      }
    }

    if (best === undefined || largest === 0) {
      break;
    }

    selected.add(best);

    for (const rule of coverage.get(best) ?? []) {
      uncovered.delete(rule);
    }
  }

  const remaining = ranked
    .filter((file) => !selected.has(file))
    .slice(0, Math.max(0, count - selected.size));

  return [...selected, ...remaining].sort();
}
