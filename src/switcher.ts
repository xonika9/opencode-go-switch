import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeKey, normalizeOrgID, sanitizeLabel } from "./sanitize.js";
import {
  anyWindowLimited,
  causeOf,
  classify,
  confirmedOut,
  exhaustedWindow,
  futureMonthlyReset,
  isUsable,
  pickNext,
  unavailableCause,
  usableAsCurrent,
  WINDOWS,
} from "./select.js";
import type { Classification } from "./select.js";
import { describeState, formatAmbiguousLabel, formatRefusal, formatStatus, formatUnknownLabel } from "./status.js";
import type { LastSwitch } from "./status.js";
import { createAccount } from "./types.js";
import type { Account, AccountInfo, Usage } from "./types.js";
import { cancelBody, ORG_HEADER, retryAfterMs } from "./usage.js";
import type { UsageCredential, UsageResult } from "./usage.js";

export interface SwitcherOptions {
  readonly pollIntervalMs: number;
  readonly fallbackCooldownMs: number;
  readonly usageTimeoutMs: number;
  /** How long a usage read may take before a limit is handled as if usage were unknown. */
  readonly limitUsageBudgetMs: number;
  readonly version: string;
  /** Where to connect an account, printed when none is connected. */
  readonly connectHint: string;
}

export interface AccountSummary {
  readonly id: string;
  readonly label: string;
  readonly state: string;
}

export interface SwitcherDeps {
  readonly now: () => number;
  readonly loadAccounts: () => Promise<readonly AccountInfo[]>;
  readonly resolveKey: (accountID: string) => Promise<UsageCredential | undefined>;
  readonly readUsage: (credential: UsageCredential, signal?: AbortSignal) => Promise<UsageResult>;
  readonly activate: (accountID: string) => Promise<void>;
  readonly loadCurrent: () => Promise<string | undefined>;
  readonly saveCurrent: (accountID: string) => Promise<void>;
  readonly notify: (event: { readonly label: string; readonly reason: string }) => void | Promise<void>;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly options: SwitcherOptions;
}

export interface HttpRequestInput {
  readonly model: { readonly providerID: string };
  request: Request;
}

export interface HttpResponseInput extends HttpRequestInput {
  response: Response;
  readonly fetch?: (request: Request) => Promise<Response>;
}

export type RetryDecision = { readonly retry: false } | { readonly retry: true; readonly delay: number };

export interface RetryInput {
  readonly error: { readonly status?: number; readonly retryAfterMs?: number };
  readonly attempt: number;
  decision: RetryDecision;
}

interface RequestState {
  /** The account whose key the request carries; null when the key belongs to no known account. */
  readonly accountID: string | null;
  readonly digest: Buffer | undefined;
  readonly tried: ReadonlySet<string>;
  readonly retryTemplate: Request | undefined;
}

type IntervalHandle = ReturnType<typeof setInterval> & { unref?: () => void };
type TimeoutHandle = ReturnType<typeof setTimeout> & { unref?: () => void };

type KeyOutcome =
  | { readonly ok: true; readonly credential: UsageCredential | undefined }
  | { readonly ok: false };

const STICKY = "sticky: still has headroom";
const STICKY_UNKNOWN = "sticky: usage unknown";
const STARTUP_RESET = "startup: earliest monthly reset";
const STARTUP_ELIGIBLE = "startup: eligible";
const STARTUP_UNKNOWN = "startup: usage unknown";
const EXPLICIT = "explicitly selected";
const RESTORED = "restored from storage";

function startupReason(account: Account, now: number): string {
  const state = classify(account, now);
  if (state.kind !== "eligible") return STARTUP_UNKNOWN;
  return futureMonthlyReset(account, now) !== null ? STARTUP_RESET : STARTUP_ELIGIBLE;
}

function stickyReason(state: Classification, rotated: boolean): string {
  return !rotated && state.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
}

/** Headers that carry the bare key: Anthropic's and Google's. */
const KEY_HEADERS = ["x-api-key", "x-goog-api-key"] as const;

function normalizeCredential(credential: UsageCredential | undefined): UsageCredential | undefined {
  if (credential === undefined) return undefined;
  const key = normalizeKey(credential.key);
  if (key === undefined) return undefined;
  return key === credential.key ? credential : { ...credential, key };
}

/** Minimum key length required before redacting a key accidentally pasted into a host label. */
const MIN_REDACTED_KEY_LENGTH = 8;

function fallbackAccountLabel(id: string, key?: string): string {
  const safeId = sanitizeLabel(id);
  if (safeId !== "" && (key === undefined || !safeId.includes(key))) return safeId;
  return "account";
}

function accountLabel(info: AccountInfo): string {
  const label = sanitizeLabel(info.label);
  if (label !== "") return label;
  return fallbackAccountLabel(info.id);
}

function requestKey(headers: Headers): string | undefined {
  for (const name of KEY_HEADERS) {
    const key = headers.get(name);
    if (key !== null) return normalizeKey(key);
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  return bearer === undefined ? undefined : normalizeKey(bearer);
}

function withKey(request: Request, credential: UsageCredential, redirect?: RequestRedirect): Request {
  const headers = new Headers(request.headers);
  const used = KEY_HEADERS.filter((name) => headers.has(name));
  for (const name of used) headers.set(name, credential.key);
  if (used.length === 0 || headers.has("authorization")) {
    headers.set("authorization", `Bearer ${credential.key}`);
  }
  const orgID = normalizeOrgID(credential.metadata?.orgID);
  if (orgID !== undefined) headers.set(ORG_HEADER, orgID);
  else headers.delete(ORG_HEADER);
  const init: RequestInit = redirect === undefined ? { headers } : { headers, redirect };
  return new Request(request, init);
}

function cloneRequest(request: Request): Request | undefined {
  try {
    return request.clone();
  } catch {
    return undefined;
  }
}

function linkSignals(...signals: Array<AbortSignal | undefined>): {
  readonly controller: AbortController;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const signal of signals) {
    if (signal === undefined) continue;
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const onAbort = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener("abort", onAbort));
  }
  const dispose = (): void => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
  if (controller.signal.aborted) dispose();
  return { controller, dispose };
}

export function createSwitcher(deps: SwitcherDeps) {
  let accounts: Account[] = [];
  let current: string | null = null;
  let currentLabel: string | null = null;
  let currentReason = "not chosen yet";
  let lastSwitch: LastSwitch | null = null;
  let ready: Promise<void> | null = null;
  let booted = false;
  let startupPoll: Promise<void> | null = null;
  let startupWait: Promise<void> | null = null;
  let startupWaitDone = false;
  let timer: IntervalHandle | null = null;
  let polling: Promise<void> | null = null;
  let pollingIDs: ReadonlySet<string> | null = null;
  let pollingPartial = false;
  let deciding: Promise<unknown> = Promise.resolve();
  let starting: Promise<void> | null = null;
  let stopped = false;
  const lifecycle = new AbortController();
  let syncEpoch = 0;
  let appliedSyncEpoch = 0;
  interface LimitUsageEntry {
    readonly promise: Promise<UsageResult>;
    readonly controller: AbortController;
    waiters: number;
  }
  const limitUsageReads = new Map<string, LimitUsageEntry>();
  const requests = new WeakMap<Request, RequestState>();
  const revisions = new WeakMap<Account, number>();
  /** The revision at which each account's key was last marked invalid. */
  const invalidations = new WeakMap<Account, number>();
  const digestSecret = randomBytes(32);
  const keyDigests = new Map<string, Buffer | "missing">();
  const redactedLabelDigests = new Map<string, Buffer>();

  const find = (id: string | null): Account | undefined =>
    id === null ? undefined : accounts.find((account) => account.id === id);

  function currentAccount(): Account | undefined {
    return find(current);
  }

  function revisionOf(account: Account): number {
    return revisions.get(account) ?? 0;
  }

  function bumpRevision(account: Account): void {
    revisions.set(account, revisionOf(account) + 1);
  }

  function keyDigest(key: string): Buffer {
    return createHmac("sha256", digestSecret).update(key).digest();
  }

  function sameDigest(a: Buffer | "missing" | undefined, b: Buffer): boolean {
    return a !== undefined && a !== "missing" && a.length === b.length && timingSafeEqual(a, b);
  }

  function resetAccountState(account: Account): void {
    account.usage = null;
    account.checkedAt = null;
    account.invalidKey = false;
    account.cooldownUntil = null;
    bumpRevision(account);
    for (const entry of detachLimitReads(account.id)) entry.controller.abort();
  }

  /** Later limits on the account start a read of their own instead of joining one already in flight. */
  function detachLimitReads(accountID: string): LimitUsageEntry[] {
    const prefix = `${accountID}:`;
    const detached: LimitUsageEntry[] = [];
    for (const [key, entry] of limitUsageReads) {
      if (!key.startsWith(prefix)) continue;
      limitUsageReads.delete(key);
      detached.push(entry);
    }
    return detached;
  }

  function redactLabelIfContainsKey(account: Account, key: string): void {
    if (key.length < MIN_REDACTED_KEY_LENGTH || !account.label.includes(key)) return;
    redactedLabelDigests.set(account.id, keyDigest(account.label));
    account.label = fallbackAccountLabel(account.id, key);
    if (current === account.id) currentLabel = account.label;
  }

  function syncKeyDigest(account: Account, digest: Buffer): boolean {
    const previous = keyDigests.get(account.id);
    keyDigests.set(account.id, digest);
    if (previous === undefined || sameDigest(previous, digest)) return false;
    resetAccountState(account);
    return true;
  }

  async function syncAccounts(): Promise<void> {
    if (stopped) return;
    const epoch = ++syncEpoch;
    const infos = await deps.loadAccounts();
    if (stopped || epoch < appliedSyncEpoch) return;
    appliedSyncEpoch = epoch;
    const previous = new Map(accounts.map((account) => [account.id, account] as const));
    const next = new Map<string, Account>();
    for (const info of infos) {
      const rawLabel = accountLabel(info);
      const redactedDigest = redactedLabelDigests.get(info.id);
      let label = rawLabel;
      if (redactedDigest !== undefined) {
        if (sameDigest(redactedDigest, keyDigest(rawLabel))) {
          label = fallbackAccountLabel(info.id);
        } else {
          redactedLabelDigests.delete(info.id);
        }
      }
      const existing = next.get(info.id);
      if (existing !== undefined) {
        existing.label = label;
        existing.disabled = info.disabled;
        continue;
      }
      const before = previous.get(info.id);
      if (before === undefined) {
        next.set(info.id, createAccount({ ...info, label }));
      } else {
        before.label = label;
        before.disabled = info.disabled;
        next.set(info.id, before);
      }
    }
    accounts = [...next.values()];
    for (const id of keyDigests.keys()) {
      if (!next.has(id)) keyDigests.delete(id);
    }
    for (const id of redactedLabelDigests.keys()) {
      if (!next.has(id)) redactedLabelDigests.delete(id);
    }
    const active = currentAccount();
    if (active !== undefined) currentLabel = active.label;
  }

  function syncAccountsBounded(signal?: AbortSignal, sync: () => Promise<void> = syncAccounts): Promise<boolean> {
    return withHostDeadline(
      sync().then(
        () => true,
        () => false,
      ),
      () => false,
      signal,
    );
  }

  function resolveKeyBounded(accountID: string, signal?: AbortSignal, timeoutMs?: number): Promise<KeyOutcome> {
    const resolve = async (): Promise<KeyOutcome> => {
      try {
        return { ok: true, credential: await deps.resolveKey(accountID) };
      } catch {
        return { ok: false };
      }
    };
    return withHostDeadline<KeyOutcome>(resolve(), () => ({ ok: false }), signal, timeoutMs);
  }

  async function detectKeyRotations(
    targets: readonly Account[] = accounts.filter((account) => !account.disabled),
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (stopped) return false;
    let rotated = false;
    await Promise.all(
      targets.map(async (account) => {
        if (stopped) return;
        const resolved = await resolveKeyBounded(account.id, signal);
        if (stopped || !resolved.ok) return;
        const normalized = normalizeCredential(resolved.credential);
        if (normalized === undefined) {
          keyDigests.set(account.id, "missing");
          markInvalid(account.id);
          return;
        }
        redactLabelIfContainsKey(account, normalized.key);
        if (syncKeyDigest(account, keyDigest(normalized.key))) rotated = true;
      }),
    );
    return rotated;
  }

  function recordUsage(account: Account, usage: Usage, now: number): void {
    account.usage = usage;
    account.checkedAt = now;
    account.invalidKey = false;
    bumpRevision(account);
  }

  interface PollOptions {
    readonly skipSync?: boolean;
    readonly excludeIDs?: ReadonlySet<string>;
  }

  async function pollOnce(opts?: PollOptions): Promise<void> {
    if (stopped) return;
    if (!opts?.skipSync) {
      const synced = await syncAccountsBounded();
      if (stopped || !synced) return;
    }
    const now = deps.now();
    const excludeIDs = opts?.excludeIDs;
    const snapshot = accounts.filter((account) => !account.disabled && !excludeIDs?.has(account.id));
    pollingIDs = new Set(snapshot.map((account) => account.id));
    await Promise.all(
      snapshot.map(async (account) => {
        if (stopped) return;
        const revisionBeforeKey = revisionOf(account);
        const resolved = await resolveKeyBounded(account.id);
        if (stopped || !resolved.ok) return;
        const normalized = normalizeCredential(resolved.credential);
        if (normalized === undefined) {
          if (revisionOf(account) !== revisionBeforeKey) return;
          keyDigests.set(account.id, "missing");
          markInvalid(account.id);
          account.checkedAt = now;
          return;
        }
        redactLabelIfContainsKey(account, normalized.key);
        const digest = keyDigest(normalized.key);
        syncKeyDigest(account, digest);
        const revisionBeforeRead = revisionOf(account);
        let result: UsageResult;
        try {
          result = await deps.readUsage(normalized, lifecycle.signal);
        } catch {
          result = { type: "unavailable" };
        }
        if (stopped) return;
        const superseded =
          !sameDigest(keyDigests.get(account.id), digest) || revisionOf(account) !== revisionBeforeRead;
        if (superseded) return;
        if (result.type === "usage") {
          recordUsage(account, result.usage, now);
        } else if (result.type === "invalid-key") {
          markInvalid(account.id);
          account.checkedAt = now;
        }
      }),
    );
  }

  function followWithFullPoll(previous: Promise<void>, opts?: PollOptions): Promise<void> {
    pollingPartial = false;
    const followOpts = opts?.skipSync ? { skipSync: true } : undefined;
    const next = previous
      .then(
        () => pollOnce(followOpts),
        () => pollOnce(followOpts),
      )
      .finally(() => {
        if (polling === next) {
          polling = null;
          pollingIDs = null;
        }
      });
    polling = next;
    return next;
  }

  function refresh(opts?: PollOptions): Promise<void> {
    if (stopped) return Promise.resolve();
    const partial = opts?.excludeIDs !== undefined && opts.excludeIDs.size > 0;
    if (polling !== null) {
      if (partial || !pollingPartial) return polling;
      return followWithFullPoll(polling, opts);
    }
    pollingPartial = partial;
    const run = pollOnce(opts).finally(() => {
      if (polling === run) {
        polling = null;
        pollingPartial = false;
        pollingIDs = null;
      }
    });
    polling = run;
    return run;
  }

  async function boot(): Promise<boolean> {
    if (stopped) return true;
    // A list that fails outright is asked for once more under the same deadline; one that never answers is not.
    const synced = await syncAccountsBounded(undefined, () => syncAccounts().catch(() => syncAccounts()));
    if (stopped) return true;
    if (!synced) return false;
    startupPoll = refresh({ skipSync: true }).catch(() => undefined);
    const stored = await withHostDeadline(deps.loadCurrent(), () => undefined);
    if (stopped) return true;
    const restored = stored === undefined || current !== null ? undefined : find(stored);
    if (restored !== undefined) {
      current = restored.id;
      currentLabel = restored.label;
      currentReason = RESTORED;
    }
    return true;
  }

  function withDeadline<T>(
    promise: Promise<T>,
    ms: number,
    onTimeout: () => T,
    signal?: AbortSignal,
    onAbort?: () => T,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve((onAbort ?? onTimeout)());
    return new Promise<T>((resolve) => {
      let settled = false;
      let limit: TimeoutHandle | undefined;
      const settle = (produce: () => T): void => {
        if (settled) return;
        settled = true;
        if (limit !== undefined) clearTimeout(limit);
        signal?.removeEventListener("abort", handleAbort);
        resolve(produce());
      };
      const handleAbort = (): void => settle(onAbort ?? onTimeout);
      const handleTimeout = (): void => settle(onTimeout);
      signal?.addEventListener("abort", handleAbort, { once: true });
      limit = setTimeout(handleTimeout, Math.max(0, ms));
      limit.unref?.();
      promise.then((value) => settle(() => value), handleTimeout);
    });
  }

  /** Bounds a call into the host, which may never settle, and gives up early on a cancelled request or on stop. */
  async function withHostDeadline<T>(
    promise: Promise<T>,
    onTimeout: () => T,
    signal?: AbortSignal,
    timeoutMs: number = deps.options.usageTimeoutMs,
  ): Promise<T> {
    const linked = linkSignals(lifecycle.signal, signal);
    try {
      const bounded = Math.max(0, Math.min(timeoutMs, deps.options.usageTimeoutMs));
      return await withDeadline(promise, bounded, onTimeout, linked.controller.signal);
    } finally {
      linked.dispose();
    }
  }

  async function awaitStartupUsage(signal: AbortSignal): Promise<void> {
    if (stopped || signal.aborted || startupWaitDone || startupPoll === null) return;
    startupWait ??= withDeadline(
      startupPoll,
      deps.options.usageTimeoutMs,
      () => undefined,
      lifecycle.signal,
    ).finally(() => {
      startupWaitDone = true;
    });
    await untilAborted(startupWait, signal);
  }

  /** Waits for shared work without tying a cancelled request to it. */
  async function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      void work.then(done, done);
    });
  }

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = deciding.then(work, work);
    deciding = run.catch(() => undefined);
    return run;
  }

  async function ignoreFailure(work: () => Promise<void> | void): Promise<void> {
    try {
      await work();
    } catch {
      return;
    }
  }

  function runSideEffect(work: () => Promise<void> | void, timeoutMs?: number): Promise<void> {
    return withHostDeadline(ignoreFailure(work), () => undefined, undefined, timeoutMs);
  }

  /** A save can outlive its deadline and land after a newer one, so a late write is followed by the current choice. */
  async function persistCurrent(id: string): Promise<void> {
    let written = id;
    for (;;) {
      await ignoreFailure(() => deps.saveCurrent(written));
      if (stopped || current === null || current === written) return;
      written = current;
    }
  }

  /** A slow host activation can return after a newer switch, so put the host back on the current choice. */
  async function activateCurrent(id: string): Promise<void> {
    let activated = id;
    for (;;) {
      await ignoreFailure(() => deps.activate(activated));
      if (stopped || current === null || current === activated) return;
      activated = current;
    }
  }

  async function switchTo(account: Account, reason: string, cause: string): Promise<void> {
    if (stopped) return;
    if (account.id === current) {
      currentLabel = account.label;
      currentReason = stickyReason(classify(account, deps.now()), false);
      return;
    }
    const previous = currentAccount()?.label ?? currentLabel;
    const id = account.id;
    const label = account.label;
    current = id;
    currentLabel = label;
    currentReason = reason;
    lastSwitch = { from: previous, to: label, cause, at: deps.now() };
    await Promise.all([
      runSideEffect(() => persistCurrent(id)),
      runSideEffect(() => activateCurrent(id)),
      runSideEffect(() => deps.notify({ label, reason: cause })),
    ]);
  }

  function markInvalid(id: string | null): void {
    const account = find(id);
    if (account === undefined) return;
    account.invalidKey = true;
    account.usage = null;
    bumpRevision(account);
    invalidations.set(account, revisionOf(account));
    detachLimitReads(account.id);
  }

  async function keyFor(
    id: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<UsageCredential | undefined> {
    const resolved = await resolveKeyBounded(id, signal, timeoutMs);
    if (!resolved.ok) return undefined;
    const account = find(id);
    const normalized = normalizeCredential(resolved.credential);
    if (normalized === undefined) {
      if (account !== undefined) keyDigests.set(account.id, "missing");
      markInvalid(id);
      return undefined;
    }
    if (account !== undefined) {
      redactLabelIfContainsKey(account, normalized.key);
      syncKeyDigest(account, keyDigest(normalized.key));
    }
    return normalized;
  }

  interface ResolvedChoice {
    readonly account: Account;
    readonly credential: UsageCredential;
  }

  async function probeRemainingWithKey(
    first: Account,
    tried: Set<string>,
    signal: AbortSignal,
  ): Promise<ResolvedChoice | undefined> {
    const batch: Account[] = [first];
    const considered = new Set(tried);
    considered.add(first.id);
    for (;;) {
      if (stopped || signal.aborted) return undefined;
      const next = pickNext(accounts, deps.now(), considered);
      if (next === undefined) break;
      considered.add(next.id);
      batch.push(next);
    }
    const outcomes = await Promise.all(
      batch.map(async (account) => ({
        account,
        credential: await keyFor(account.id, signal, deps.options.usageTimeoutMs),
      })),
    );
    if (stopped || signal.aborted) return undefined;
    let chosen: ResolvedChoice | undefined;
    for (const outcome of outcomes) {
      if (outcome.credential === undefined) {
        tried.add(outcome.account.id);
      } else if (chosen === undefined) {
        tried.add(outcome.account.id);
        chosen = { account: outcome.account, credential: outcome.credential };
      }
    }
    return chosen;
  }

  async function pickWithKey(tried: Set<string>, signal: AbortSignal): Promise<ResolvedChoice | undefined> {
    const deadline = Date.now() + deps.options.usageTimeoutMs;
    for (;;) {
      if (stopped || signal.aborted) return undefined;
      const candidate = pickNext(accounts, deps.now(), tried);
      if (candidate === undefined) return undefined;
      tried.add(candidate.id);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return await probeRemainingWithKey(candidate, tried, signal);
      const credential = await keyFor(candidate.id, signal, remaining);
      if (credential !== undefined) return { account: candidate, credential };
    }
  }

  async function readUsageBounded(
    accountID: string,
    digest: Buffer,
    credential: UsageCredential,
    signal: AbortSignal | undefined,
    onTimeout: () => void,
  ): Promise<UsageResult> {
    const linked = linkSignals(lifecycle.signal, signal);
    if (linked.controller.signal.aborted) return { type: "unavailable" };
    const readKey = `${accountID}:${digest.toString("hex")}`;
    let entry = limitUsageReads.get(readKey);
    if (entry === undefined) {
      const readLink = linkSignals(lifecycle.signal);
      let raw: Promise<UsageResult>;
      try {
        raw = deps.readUsage(credential, readLink.controller.signal);
      } catch {
        raw = Promise.resolve({ type: "unavailable" });
      }
      const created: LimitUsageEntry = {
        controller: readLink.controller,
        waiters: 0,
        promise: raw
          .catch((): UsageResult => ({ type: "unavailable" }))
          .finally(() => {
            readLink.dispose();
            if (limitUsageReads.get(readKey) === created) limitUsageReads.delete(readKey);
          }),
      };
      limitUsageReads.set(readKey, created);
      entry = created;
    }
    entry.waiters += 1;
    let released = false;
    const releaseWaiter = (aborted: boolean): void => {
      if (released) return;
      released = true;
      entry.waiters -= 1;
      if (aborted && entry.waiters <= 0) {
        if (limitUsageReads.get(readKey) === entry) limitUsageReads.delete(readKey);
        entry.controller.abort(signal?.reason ?? lifecycle.signal.reason);
      }
    };
    try {
      return await withDeadline(
        entry.promise,
        deps.options.limitUsageBudgetMs,
        () => {
          onTimeout();
          if (limitUsageReads.get(readKey) === entry) limitUsageReads.delete(readKey);
          entry.controller.abort();
          return { type: "unavailable" };
        },
        linked.controller.signal,
        () => {
          releaseWaiter(true);
          return { type: "unavailable" };
        },
      );
    } finally {
      releaseWaiter(false);
      linked.dispose();
    }
  }

  interface LimitReads {
    endpointTimedOut: boolean;
  }

  type LimitOutcome = { readonly kind: "stands" } | { readonly kind: "switch"; readonly cause: string };

  async function noteLimit(
    id: string | null,
    response: Response,
    reads: LimitReads,
    requestDigest?: Buffer,
    signal?: AbortSignal,
  ): Promise<LimitOutcome> {
    if (stopped || signal?.aborted) return { kind: "stands" };
    const account = find(id);
    if (account === undefined) return { kind: "switch", cause: "limit" };
    const credential = await keyFor(account.id, signal);
    if (stopped || signal?.aborted) return { kind: "stands" };
    if (credential === undefined) {
      if (account.invalidKey) return { kind: "switch", cause: causeOf(account, { kind: "invalid-key" }) };
      if (requestDigest !== undefined && !sameDigest(keyDigests.get(account.id), requestDigest)) {
        return { kind: "switch", cause: "limit" };
      }
    } else {
      const digest = keyDigest(credential.key);
      if (requestDigest !== undefined && !sameDigest(digest, requestDigest)) {
        return { kind: "switch", cause: "limit" };
      }
      const invalidation = invalidations.get(account);
      const result: UsageResult = reads.endpointTimedOut
        ? { type: "unavailable" }
        : await readUsageBounded(account.id, digest, credential, signal, () => {
            reads.endpointTimedOut = true;
          });
      if (stopped || signal?.aborted) return { kind: "stands" };
      if (!sameDigest(keyDigests.get(account.id), digest)) return { kind: "switch", cause: "limit" };
      const settledAt = deps.now();
      if (result.type === "usage") {
        // A 401 that arrived during the read is newer evidence about the key than this usage.
        if (account.invalidKey && invalidations.get(account) !== invalidation) {
          return { kind: "switch", cause: causeOf(account, { kind: "invalid-key" }) };
        }
        recordUsage(account, result.usage, settledAt);
        const exhausted = exhaustedWindow(result.usage, settledAt);
        if (exhausted !== null) {
          void refresh({ excludeIDs: new Set([account.id]) }).catch(() => undefined);
          return {
            kind: "switch",
            cause: causeOf(account, { kind: "exhausted", label: exhausted.label, until: exhausted.until }),
          };
        }
        const hasHeadroom = !anyWindowLimited(result.usage);
        if (hasHeadroom) return { kind: "stands" };
      }
      if (result.type === "invalid-key") {
        markInvalid(account.id);
        return { kind: "switch", cause: causeOf(account, { kind: "invalid-key" }) };
      }
    }
    if (stopped || signal?.aborted) return { kind: "stands" };
    const settledAt = deps.now();
    const wait = retryAfterMs(response.headers.get("retry-after"), settledAt);
    const cooldownMs = wait ?? deps.options.fallbackCooldownMs;
    const until = settledAt + cooldownMs;
    const nextUntil = account.cooldownUntil === null ? until : Math.max(account.cooldownUntil, until);
    account.cooldownUntil = nextUntil;
    bumpRevision(account);
    if (!reads.endpointTimedOut) void refresh({ excludeIDs: new Set([account.id]) }).catch(() => undefined);
    const state = classify(account, settledAt);
    return {
      kind: "switch",
      cause: isUsable(state) ? causeOf(account, { kind: "cooldown", until: nextUntil }) : causeOf(account, state),
    };
  }

  function isStale(account: Account, now: number): boolean {
    if (account.disabled) return false;
    if (account.checkedAt === null) return true;
    if (now < account.checkedAt) return true;
    if (now - account.checkedAt >= deps.options.pollIntervalMs) return true;
    if (account.invalidKey) return true;
    if (account.usage === null) return false;
    const checkedAt = account.checkedAt;
    const usage = account.usage;
    return WINDOWS.some((spec) => {
      const window = usage[spec.key];
      return window.limited && window.resetsAt !== null && checkedAt < window.resetsAt && now >= window.resetsAt;
    });
  }

  async function refreshIfStale(skipSync = false): Promise<boolean> {
    const now = deps.now();
    if (!accounts.some((account) => isStale(account, now))) return false;
    const missingFromInFlight =
      polling !== null &&
      accounts.some((account) => !account.disabled && !pollingIDs?.has(account.id));
    const pollOpts = skipSync ? { skipSync: true } : undefined;
    await refresh(pollOpts);
    if (missingFromInFlight && accounts.some((account) => isStale(account, deps.now()))) {
      await refresh(pollOpts);
    }
    return true;
  }

  function statusText(): string {
    return formatStatus({
      version: deps.options.version,
      connectHint: deps.options.connectHint,
      accounts,
      currentID: current,
      reason: currentReason,
      lastSwitch,
      now: deps.now(),
    });
  }

  function selectByLabel(wanted: string): Promise<string | null> {
    return serialize(async () => {
      const lower = wanted.toLowerCase();
      const matches = accounts.filter((account) => account.label.toLowerCase() === lower);
      if (matches.length === 0) {
        return formatUnknownLabel(
          wanted,
          accounts.map((account) => account.label),
        );
      }
      if (matches.length > 1) {
        return formatAmbiguousLabel(
          wanted,
          matches.map((account) => account.label),
        );
      }
      const target = matches[0]!;
      const now = deps.now();
      const state = classify(target, now);
      if (!isUsable(state)) return formatRefusal(target.label, state, now);
      if (target.id !== current) await switchTo(target, EXPLICIT, EXPLICIT);
      return null;
    });
  }

  async function tryKeepCurrent(
    account: Account,
    state: Classification,
    tried: Set<string>,
    signal: AbortSignal,
  ): Promise<ResolvedChoice | undefined> {
    tried.add(account.id);
    const beforeCheckedAt = account.checkedAt;
    const credential = await keyFor(account.id, signal);
    if (stopped || signal.aborted || credential === undefined) return undefined;
    const rotated = beforeCheckedAt !== null && account.checkedAt === null;
    if (current === account.id) {
      currentReason = stickyReason(state, rotated);
    }
    return { account, credential };
  }

  /** The host's own key went out, so its response says nothing about the current account unless the keys match. */
  function passThroughState(request: Request): RequestState {
    const key = requestKey(request.headers);
    const digest = key === undefined ? undefined : keyDigest(key);
    const owns = (id: string): boolean => digest !== undefined && sameDigest(keyDigests.get(id), digest);
    const accountID =
      current !== null && owns(current) ? current : (accounts.find((account) => owns(account.id))?.id ?? null);
    return {
      accountID,
      digest,
      tried: new Set(accountID === null ? [] : [accountID]),
      retryTemplate: undefined,
    };
  }

  interface SyncState {
    synced: boolean;
  }

  async function pickAfterRecovery(
    tried: Set<string>,
    syncState: SyncState,
    signal: AbortSignal,
  ): Promise<ResolvedChoice | undefined> {
    const cancelled = (): boolean => stopped || signal.aborted;
    let next = await pickWithKey(tried, signal);
    if (cancelled()) return undefined;
    if (next === undefined) {
      if (await detectKeyRotations(accounts.filter((a) => !a.disabled && !tried.has(a.id)), signal)) {
        if (cancelled()) return undefined;
        next = await pickWithKey(tried, signal);
      }
    }
    if (cancelled()) return undefined;
    if (next === undefined && !syncState.synced) {
      syncState.synced = true;
      await syncAccountsBounded(signal);
      if (cancelled()) return undefined;
      const afterSync = currentAccount();
      if (afterSync !== undefined && !tried.has(afterSync.id)) {
        const afterState = classify(afterSync, deps.now());
        if (isUsable(afterState)) {
          const kept = await tryKeepCurrent(afterSync, afterState, tried, signal);
          if (cancelled()) return undefined;
          if (kept !== undefined) return kept;
        }
      }
      next = await pickWithKey(tried, signal);
    }
    if (cancelled()) return undefined;
    return next;
  }

  interface FailoverInput {
    readonly tried: Set<string>;
    readonly syncState: SyncState;
    readonly signal: AbortSignal;
    readonly active?: Account;
    readonly rotateActive?: boolean;
    readonly excludeActiveID?: string | null;
    readonly causeFor: (
      next: Account,
      failedActive: Account | undefined,
    ) => { readonly cause: string; readonly reason: string };
  }

  async function failover(input: FailoverInput): Promise<ResolvedChoice | undefined> {
    const { tried, signal } = input;
    const cancelled = (): boolean => stopped || signal.aborted;
    let failedActive: Account | undefined;
    const active = input.active;
    if (active !== undefined && !tried.has(active.id) && active.id !== input.excludeActiveID) {
      if (input.rotateActive === true && !usableAsCurrent(active, deps.now()) && !active.disabled) {
        await detectKeyRotations([active], signal);
        if (cancelled()) return undefined;
      }
      const state = classify(active, deps.now());
      if (isUsable(state)) {
        const kept = await tryKeepCurrent(active, state, tried, signal);
        if (cancelled()) return undefined;
        if (kept !== undefined) return kept;
        failedActive = active;
      }
    }
    const next = await pickAfterRecovery(tried, input.syncState, signal);
    if (cancelled() || next === undefined) return undefined;
    if (next.account.id === current) {
      currentLabel = next.account.label;
      currentReason = stickyReason(classify(next.account, deps.now()), false);
      return next;
    }
    const { cause, reason } = input.causeFor(next.account, failedActive);
    await switchTo(next.account, reason, cause);
    return next;
  }

  async function begin(): Promise<void> {
    if (stopped) return;
    await api.init();
    if (stopped) return;
    if (timer === null && deps.options.pollIntervalMs > 0) {
      timer = setInterval(() => {
        if (!stopped) void refresh().catch(() => undefined);
      }, deps.options.pollIntervalMs);
      timer.unref?.();
    }
  }

  const api = {
    init(): Promise<void> {
      if (stopped) return ready ?? Promise.resolve();
      if (ready === null) {
        const run = boot().then((ok) => {
          if (ok) booted = true;
          else if (ready === run) ready = null;
        });
        ready = run;
      }
      return ready;
    },

    start(): Promise<void> {
      if (stopped) return Promise.resolve();
      starting ??= begin();
      return starting;
    },

    async stop(): Promise<void> {
      stopped = true;
      lifecycle.abort();
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      await Promise.allSettled([ready, starting]);
    },

    refresh(): Promise<void> {
      return refresh();
    },

    listAccounts(): readonly AccountSummary[] {
      const now = deps.now();
      return accounts.map((account) => ({
        id: account.id,
        label: account.label,
        state: describeState(classify(account, now), now),
      }));
    },

    async status(label?: string): Promise<string> {
      const wasBooted = booted;
      const beforeSyncEpoch = syncEpoch;
      await api.init();
      const synced =
        !wasBooted && !booted
          ? false
          : syncEpoch !== beforeSyncEpoch
            ? booted
            : await syncAccountsBounded();
      await detectKeyRotations();
      await refreshIfStale(synced);

      const wanted = label === undefined ? undefined : sanitizeLabel(label);
      const refusal = wanted === undefined || wanted === "" ? null : await selectByLabel(wanted);
      const text = statusText();
      return refusal === null ? text : `${refusal}\n\n${text}`;
    },

    async onRequest(input: HttpRequestInput): Promise<void> {
      try {
        const signal = input.request.signal;
        const cancelled = (): boolean => stopped || signal.aborted;
        if (cancelled()) return;
        const beforeSyncEpoch = syncEpoch;
        await untilAborted(api.init(), signal);
        if (cancelled()) return;
        const syncState: SyncState = { synced: syncEpoch !== beforeSyncEpoch || !booted };
        const tried = new Set<string>();
        let chosen: ResolvedChoice | undefined;

        if (currentAccount() === undefined) {
          if (currentLabel === null) {
            await awaitStartupUsage(signal);
            if (cancelled()) return;
            if (!booted && accounts.length > 0) {
              // The host answered only after startup gave up: restore the stored choice before making a new one.
              await untilAborted(api.init(), signal);
              if (cancelled()) return;
            }
          }
          chosen = await serialize(async () => {
            if (cancelled()) return undefined;
            const existing = currentAccount();
            return await failover({
              tried,
              syncState,
              signal,
              active: existing,
              causeFor: (next) => {
                if (existing !== undefined) {
                  const cause = unavailableCause(existing, classify(existing, deps.now()));
                  return { cause, reason: `switched: ${cause}` };
                }
                if (currentLabel !== null) {
                  const cause = `${currentLabel} removed`;
                  return { cause, reason: `switched: ${cause}` };
                }
                const reason = startupReason(next, deps.now());
                return { cause: reason, reason };
              },
            });
          });
        } else {
          const initial = currentAccount()!;
          const state = classify(initial, deps.now());
          if (isUsable(state)) {
            chosen = await tryKeepCurrent(initial, state, tried, signal);
            if (cancelled()) return;
          }
          if (chosen === undefined) {
            chosen = await serialize(async () => {
              if (cancelled()) return undefined;
              const active = currentAccount();
              return await failover({
                tried,
                syncState,
                signal,
                active,
                rotateActive: true,
                causeFor: () => {
                  const failed = active ?? initial;
                  const cause =
                    active === undefined && currentLabel !== null
                      ? `${currentLabel} removed`
                      : unavailableCause(failed, classify(failed, deps.now()));
                  return { cause, reason: `switched: ${cause}` };
                },
              });
            });
          }
        }

        if (cancelled()) return;
        if (chosen === undefined) {
          requests.set(input.request, passThroughState(input.request));
          return;
        }
        const replaced = withKey(input.request, chosen.credential);
        requests.set(replaced, {
          accountID: chosen.account.id,
          digest: keyDigest(chosen.credential.key),
          tried,
          retryTemplate: replaced.body === null ? undefined : cloneRequest(replaced),
        });
        input.request = replaced;
      } catch {
        return;
      }
    },

    releaseRequest(request: Request): void {
      const state = requests.get(request);
      if (state === undefined) return;
      requests.delete(request);
      cancelBody(state.retryTemplate?.body);
    },

    async onResponse(input: HttpResponseInput): Promise<void> {
      const first = input.response;
      if (first.status !== 401 && first.status !== 402 && first.status !== 429) {
        api.releaseRequest(input.request);
        return;
      }
      let response = first;
      let base: Request | undefined;
      let state: RequestState | undefined;
      try {
        state = requests.get(input.request);
        try {
          const signal = input.request.signal;
          const cancelled = (): boolean => stopped || signal.aborted;
          if (cancelled()) return;
          await untilAborted(api.init(), signal);
          if (cancelled()) return;
          base = state?.retryTemplate ?? cloneRequest(input.request);
          let accountID = state === undefined ? current : state.accountID;
          let digest = state?.digest;
          const tried = new Set<string>(state?.tried ?? (accountID === null ? [] : [accountID]));
          const reads: LimitReads = { endpointTimedOut: false };
          const syncState: SyncState = { synced: false };

          for (;;) {
            if (cancelled()) return;
            let cause: string;
            if (response.status === 401) {
              if (digest === undefined || (accountID !== null && sameDigest(keyDigests.get(accountID), digest))) {
                markInvalid(accountID);
              }
              const failed = find(accountID);
              cause = failed === undefined ? "limit" : causeOf(failed, { kind: "invalid-key" });
            } else if (response.status === 429 || response.status === 402) {
              const outcome = await noteLimit(accountID, response, reads, digest, signal);
              if (cancelled()) return;
              if (outcome.kind === "stands") {
                if (response !== first) input.response = response;
                return;
              }
              cause = outcome.cause;
            } else {
              if (response !== first) input.response = response;
              return;
            }

            if (cancelled()) return;
            const chosen = await serialize(async (): Promise<ResolvedChoice | undefined> => {
              if (cancelled()) return undefined;
              const active = currentAccount();
              return await failover({
                tried,
                syncState,
                signal,
                active,
                excludeActiveID: accountID,
                causeFor: (_next, failedActive) => {
                  const switchCause =
                    failedActive !== undefined
                      ? unavailableCause(failedActive, classify(failedActive, deps.now()))
                      : cause;
                  return { cause: switchCause, reason: `switched: ${switchCause}` };
                },
              });
            });
            if (cancelled() || chosen === undefined) return;

            const template = base === undefined ? undefined : cloneRequest(base);
            if (template === undefined) return;
            const superseded = response;
            response = await (input.fetch ?? deps.fetch)(withKey(template, chosen.credential, "manual"));
            if (superseded !== first) cancelBody(superseded.body);
            accountID = chosen.account.id;
            digest = keyDigest(chosen.credential.key);
          }
        } finally {
          requests.delete(input.request);
          cancelBody((base ?? state?.retryTemplate)?.body);
          if (input.response !== first) cancelBody(first.body);
          if (response !== first && input.response !== response) cancelBody(response.body);
        }
      } catch {
        return;
      }
    },

    async onRetry(input: RetryInput): Promise<void> {
      try {
        if (stopped) return;
        await api.init();
        if (stopped) return;
        const status = input.error.status;
        if (status !== 429 && status !== 402) return;
        if (accounts.length === 0) return;
        if (!input.decision.retry) return;
        const delay = Math.max(0, Number.isFinite(input.decision.delay) ? input.decision.delay : 0);
        if (!accounts.every((account) => confirmedOut(account, deps.now() + delay))) return;
        const synced = await syncAccountsBounded();
        if (stopped || !synced || accounts.length === 0) return;
        await detectKeyRotations();
        if (stopped) return;
        if (accounts.every((account) => confirmedOut(account, deps.now() + delay))) {
          input.decision = { retry: false };
        }
      } catch {
        return;
      }
    },
  };

  return api;
}

export type Switcher = ReturnType<typeof createSwitcher>;
