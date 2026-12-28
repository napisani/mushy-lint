import { selectByCoverage } from "../src/stratified-selection.ts";

let count: 0 | 1 | 2 | 3 = 0;
let coverBoth = false;
let swapped = false;

export function candidates(
  size: 0 | 1 | 2 | 3,
  broad: boolean,
  reverse: boolean,
) {
  count = size;
  coverBoth = broad;
  swapped = reverse;
}

export function FirstSelectionMaximizesUncoveredRulesAndTiesFollowRanking(): boolean {
  const ranked = swapped ? ["c", "b", "a"] : ["a", "b", "c"];

  const coverage = new Map([
    ["a", new Set(["r1"])],
    ["b", new Set(coverBoth ? ["r1", "r2"] : ["r1"])],
    ["c", new Set(["r2"])],
  ]);

  const output = selectByCoverage(ranked, coverage, ["r1", "r2"], count);

  if (count === 0) {
    return output.length === 0;
  }

  if (count === 1) {
    return output[0] === (coverBoth ? "b" : ranked[0]) && output.length === 1;
  }

  return (
    new Set(output).size === count &&
    output.some((file) => coverage.get(file)?.has("r1")) &&
    output.some((file) => coverage.get(file)?.has("r2"))
  );
}
