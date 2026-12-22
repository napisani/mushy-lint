export function retryDelay(attempt: number, retryAfterMs: number): number {
  return Math.max(retryAfterMs, Math.min(1000 * 2 ** (attempt - 1), 10000));
}
