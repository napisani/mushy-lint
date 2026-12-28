import { retryDelay } from "../src/retry-delay.ts";

type Attempt = 1 | 2 | 4 | 5 | 12;

type Delay = 0 | 5 | 3000 | 25000;

let attempt: Attempt = 1;
let retryAfter: Delay = 0;

export function schedule(n: Attempt, serverDelay: Delay) {
  attempt = n;
  retryAfter = serverDelay;
}

const exponential: Record<Attempt, number> = {
  1: 1000,
  2: 2000,
  4: 8000,
  5: 10000,
  12: 10000,
};

export function honorsTheRetryAfterWithoutRemovingTheLocalBackoff(): boolean {
  return (
    retryDelay(attempt, retryAfter) ===
    Math.max(exponential[attempt], retryAfter)
  );
}
