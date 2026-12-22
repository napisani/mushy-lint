type Outcome = "planned" | "scored" | "not-evaluated";

type Target = "first" | "second";

let planned = false;
let first: Outcome = "planned";
let second: Outcome = "planned";
let reported = false;

export function planTargets() {
  planned = true;
}

export function finish(target: Target, outcome: "scored" | "not-evaluated") {
  if (!planned || reported) {
    return;
  }

  if (target === "first" && first === "planned") {
    first = outcome;
  }

  if (target === "second" && second === "planned") {
    second = outcome;
  }
}

export function report() {
  if (planned && first !== "planned" && second !== "planned") {
    reported = true;
  }
}

export function reportAccountsForBothTargets(): boolean {
  return !reported || (first !== "planned" && second !== "planned");
}

export function providerCannotCompleteUnplannedWork(): boolean {
  return planned || (first === "planned" && second === "planned");
}
