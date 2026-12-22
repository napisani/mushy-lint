import { batchPlacement } from "../src/batch-placement.ts";

type Count = 0 | 1 | 9 | 10;

let count: Count = 0;
let long = false;
let capped = false;

export function beforeNext(
  questionCount: Count,
  oversized: boolean,
  full: boolean,
) {
  count = questionCount;
  long = oversized;
  capped = full;
}

export function ThePlannerMatchesActualJsonSizeAndKeepsEachQuestionWhole(): boolean {
  const empty = "{}".length;

  const previous = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`q${i}`, "old"]),
  );

  const one = long ? "x".repeat(200) : "new";
  const bytes = JSON.stringify(previous).length;
  const maxQuestions = capped ? 1 : 12;
  const maxBytes = 112;
  const separate = JSON.stringify({ q0: one }).length;
  const id = `q${count}`;
  const together = JSON.stringify({ ...previous, [id]: one }).length;

  const next = batchPlacement(
    count,
    bytes,
    empty,
    JSON.stringify(one).length,
    maxQuestions,
    maxBytes,
  );

  if (separate > maxBytes) {
    return next.kind === "oversized";
  }

  if (count >= maxQuestions || together > maxBytes) {
    return next.kind === "split" && next.id === "q0" && next.bytes === separate;
  }

  return next.kind === "append" && next.id === id && next.bytes === together;
}
