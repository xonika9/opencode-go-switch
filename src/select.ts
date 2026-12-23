import type { Account, Usage, WindowName } from "./types.js";

export interface WindowSpec {
  readonly key: WindowName;
  readonly label: string;
}

export const WINDOWS: readonly WindowSpec[] = [
  { key: "rolling", label: "5h" },
  { key: "weekly", label: "weekly" },
  { key: "monthly", label: "monthly" },
];

export interface ExhaustedWindow {
  readonly window: WindowName;
  readonly label: string;
  readonly until: number | null;
}

const infinity = (value: number | null): number => value ?? Number.POSITIVE_INFINITY;

export function exhaustedWindow(usage: Usage, now: number): ExhaustedWindow | null {
  let found: ExhaustedWindow | null = null;
  for (const spec of WINDOWS) {
    const window = usage[spec.key];
    if (!window.limited) continue;
    if (window.resetsAt !== null && now >= window.resetsAt) continue;
    if (found === null || infinity(window.resetsAt) >= infinity(found.until)) {
      found = { window: spec.key, label: spec.label, until: window.resetsAt };
    }
  }
  return found;
}

export type Block =
  | { readonly kind: "disabled" }
  | { readonly kind: "invalid-key" }
  | { readonly kind: "exhausted"; readonly label: string; readonly until: number | null }
  | { readonly kind: "cooldown"; readonly until: number };

export type Classification =
  | { readonly kind: "eligible" }
  | { readonly kind: "unknown" }
  | Block;

export function classify(account: Account, now: number): Classification {
  if (account.disabled) return { kind: "disabled" };
  if (account.invalidKey) return { kind: "invalid-key" };
  if (account.usage !== null) {
    const exhausted = exhaustedWindow(account.usage, now);
    if (exhausted !== null) {
      return { kind: "exhausted", label: exhausted.label, until: exhausted.until };
    }
  }
  if (account.cooldownUntil !== null && now < account.cooldownUntil) {
    return { kind: "cooldown", until: account.cooldownUntil };
  }
  return account.usage === null ? { kind: "unknown" } : { kind: "eligible" };
}

export function isUsable(
  state: Classification,
): state is { readonly kind: "eligible" } | { readonly kind: "unknown" } {
  return state.kind === "eligible" || state.kind === "unknown";
}

export function usableAsCurrent(account: Account, now: number): boolean {
  return isUsable(classify(account, now));
}

export function confirmedOut(account: Account, now: number): boolean {
  const kind = classify(account, now).kind;
  return kind === "exhausted" || kind === "invalid-key" || kind === "disabled";
}

export function anyWindowLimited(usage: Usage): boolean {
  return WINDOWS.some((spec) => usage[spec.key].limited);
}

export function causeOf(account: Account, state: Classification): string {
  switch (state.kind) {
    case "eligible":
      return `${account.label} has headroom`;
    case "unknown":
      return `${account.label} usage unknown`;
    case "disabled":
      return `${account.label} disabled`;
    case "invalid-key":
      return `${account.label} invalid key`;
    case "exhausted":
      return `${account.label} ${state.label} limit`;
    case "cooldown":
      return `${account.label} cooling down`;
  }
}

export function unavailableCause(account: Account, state: Classification): string {
  return isUsable(state) ? `${account.label} key unavailable` : causeOf(account, state);
}

export function monthlyReset(account: Account): number | null {
  return account.usage?.monthly.resetsAt ?? null;
}

export function futureMonthlyReset(account: Account, now: number): number | null {
  const reset = monthlyReset(account);
  return reset !== null && reset > now ? reset : null;
}

const FUTURE_RESET = 0;
const NO_USABLE_RESET = 1;
const UNKNOWN_USAGE = 2;

interface Ranked {
  readonly account: Account;
  readonly group: number;
  readonly reset: number | null;
}

function rankOf(account: Account, now: number): Ranked | null {
  const state = classify(account, now);
  if (state.kind === "unknown") {
    return { account, group: UNKNOWN_USAGE, reset: null };
  }
  if (state.kind !== "eligible") return null;
  const reset = futureMonthlyReset(account, now);
  if (reset === null) {
    return { account, group: NO_USABLE_RESET, reset: null };
  }
  return { account, group: FUTURE_RESET, reset };
}

function compare(a: Ranked, b: Ranked): number {
  if (a.group !== b.group) return a.group - b.group;
  const aReset = infinity(a.reset);
  const bReset = infinity(b.reset);
  if (aReset !== bReset) return aReset - bReset;
  const byLabel = a.account.label.localeCompare(b.account.label, "en");
  if (byLabel !== 0) return byLabel;
  return a.account.id.localeCompare(b.account.id, "en");
}

export function candidates(
  accounts: readonly Account[],
  now: number,
  exclude?: ReadonlySet<string>,
): Account[] {
  const ranked: Ranked[] = [];
  for (const account of accounts) {
    if (exclude?.has(account.id) === true) continue;
    const entry = rankOf(account, now);
    if (entry !== null) ranked.push(entry);
  }
  ranked.sort(compare);
  return ranked.map((entry) => entry.account);
}

export function pickNext(
  accounts: readonly Account[],
  now: number,
  exclude?: ReadonlySet<string>,
): Account | undefined {
  return candidates(accounts, now, exclude)[0];
}
