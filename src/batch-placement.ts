type Placement =
  | { kind: "oversized" }
  | { kind: "append" | "split"; id: string; bytes: number };

export function batchPlacement(
  count: number,
  batchBytes: number,
  emptyBytes: number,
  questionBytes: number,
  maxQuestions: number,
  maxInputBytes: number,
): Placement {
  // The JSON field adds two quotes and a colon around the generated key.
  const bytesWithoutKey = questionBytes + 3;
  const single = emptyBytes + "q0".length + bytesWithoutKey;

  if (single > maxInputBytes) {
    return { kind: "oversized" };
  }

  const id = `q${count}`;
  const next = batchBytes + id.length + bytesWithoutKey + Number(count > 0);

  return count >= maxQuestions || next > maxInputBytes
    ? { kind: "split", id: "q0", bytes: single }
    : { kind: "append", id, bytes: next };
}
