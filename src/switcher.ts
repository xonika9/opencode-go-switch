import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  anyWindowLimited,
  causeOf,
  classify,
  confirmedOut,
  exhaustedWindow,
  isUsable,
  monthlyReset,
  pickNext,
  usableAsCurrent,
  WINDOWS,
} from "./select.js";
import { describeState, formatAmbiguousLabel, formatRefusal, formatStatus, formatUnknownLabel } from "./status.js";
import type { LastSwitch } from "./status.js";
import { createAccount } from "./types.js";
import type { Account, AccountInfo, Usage } from "./types.js";
import type { UsageCredential, UsageResult } from "./usage.js";
import { retryAfterMs } from "./usage.js";

export interface SwitcherOptions {
  readonly pollIntervalMs: number;
  readonly fallbackCooldownMs: number;
  /** How long the first request waits for the startup usage poll. */
  readonly usageTimeoutMs: number;
  /** How long a usage read may take before a limit is handled as if usage were unknown. */
  readonly limitUsageBudgetMs: number;
  readonly version: string;
  /** Where to connect an account, printed when none is connected. */
  readonly connectHint: string;
}

/** Key-free summary of a connected account, safe for UI completions and status listings. */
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

/** The part of an OpenCode session HTTP hook this plugin cares about. */
export interface HttpRequestInput {
  readonly model: { readonly providerID: string };
  request: Request;
}

export interface HttpResponseInput extends HttpRequestInput {
  response: Response;
  /** Sends the retries of this request; `deps.fetch` when absent. */
  readonly fetch?: (request: Request) => Promise<Response>;
}

/** What OpenCode may decide after a failed attempt. */
export type RetryDecision = { readonly retry: false } | { readonly retry: true; readonly delay: number };

/** The part of OpenCode's provider retry hook this plugin reads and edits. */
export interface RetryInput {
  readonly error: { readonly status?: number; readonly retryAfterMs?: number };
  readonly attempt: number;
  decision: RetryDecision;
}

interface RequestState {
  accountID: string;
  digest: Buffer;
  tried: Set<string>;
  /** Unread copy of the body, taken before OpenCode sends the request. */
  template: Request | undefined;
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
  const reset = monthlyReset(account);
  return reset !== null && reset > now ? STARTUP_RESET : STARTUP_ELIGIBLE;
}

/** Headers that carry the bare key: Anthropic's and Google's. */
const KEY_HEADERS = ["x-api-key", "x-goog-api-key"] as const;
const ORG_HEADER = "x-opencode-org-id";

/** ASCII control chars and non-Latin-1 chars that Fetch rejects in HTTP headers. */
const INVALID_KEY_CHARS = /[\x00-\x1f\x7f]|[^\x00-\xff]/;

/** ANSI escape sequences (CSI, OSC, and 2-byte ESC) that could spoof terminal output. */
const ANSI_ESCAPE =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]/g;

/** Remaining control characters outside normal whitespace. */
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** Trims a resolved API key and rejects empty or control-character values without echoing them. */
export function normalizeKey(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "" || INVALID_KEY_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

/** Strips ANSI escapes and control characters and collapses whitespace into a single line. */
export function sanitizeLabel(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE, "")
    .replace(CONTROL_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCredential(credential: UsageCredential | undefined): UsageCredential | undefined {
  if (credential === undefined) return undefined;
  const key = normalizeKey(credential.key);
  if (key === undefined) return undefined;
  return key === credential.key ? credential : { ...credential, key };
}

function accountLabel(info: AccountInfo): string {
  const label = sanitizeLabel(info.label);
  return label === "" ? sanitizeLabel(info.id) || info.id : label;
}

function validOrgID(credential: UsageCredential): string | null {
  const raw = credential.metadata?.orgID;
  if (typeof raw !== "string") return null;
  if (/[\r\n\0]|[^\x00-\xff]/.test(raw)) return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Puts the key on the request in whichever header the caller already uses, so the provider keeps
 * accepting it and no other account's key stays behind. Also sets or clears `x-opencode-org-id`
 * from the target credential so an org header never leaks across switched accounts.
 */
function withKey(request: Request, credential: UsageCredential, redirect?: RequestRedirect): Request {
  const headers = new Headers(request.headers);
  const used = KEY_HEADERS.filter((name) => headers.has(name));
  for (const name of used) headers.set(name, credential.key);
  if (used.length === 0 || headers.has("authorization")) {
    headers.set("authorization", `Bearer ${credential.key}`);
  }
  const orgID = validOrgID(credential);
  if (orgID !== null) headers.set(ORG_HEADER, orgID);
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

/** Links optional external signals onto a fresh controller and returns a cleanup for its listeners. */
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

/**
 * Owns the account list, the current account, usage knowledge, and the request hooks.
 * All I/O arrives through `deps`, so tests drive it without a real OpenCode or network.
 */
export function createSwitcher(deps: SwitcherDeps) {
  let accounts: Account[] = [];
  let current: string | null = null;
  let currentLabel: string | null = null;
  let currentReason = "not chosen yet";
  let lastSwitch: LastSwitch | null = null;
  let ready: Promise<void> | null = null;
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
    readonly dispose: () => void;
    waiters: number;
  }
  const limitUsageReads = new Map<string, LimitUsageEntry>();
  const requests = new WeakMap<Request, RequestState>();
  const revisions = new WeakMap<Account, number>();
  const digestSecret = randomBytes(32);
  /** Per-switcher in-memory HMAC digests by account id (`null` means previously missing/empty). */
  const keyDigests = new Map<string, Buffer | null>();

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

  function sameDigest(a: Buffer | null | undefined, b: Buffer): boolean {
    return a !== undefined && a !== null && a.length === b.length && timingSafeEqual(a, b);
  }

  function resetAccountState(account: Account): void {
    account.usage = null;
    account.checkedAt = null;
    account.invalidKey = false;
    account.cooldownUntil = null;
    bumpRevision(account);
    const prefix = `${account.id}:`;
    for (const [key, entry] of limitUsageReads) {
      if (key.startsWith(prefix)) {
        limitUsageReads.delete(key);
        entry.controller.abort();
      }
    }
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
      const label = accountLabel(info);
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
    const active = currentAccount();
    if (active !== undefined) currentLabel = active.label;
  }

  function syncAccountsBounded(): Promise<boolean> {
    return withDeadline(
      syncAccounts().then(
        () => true,
        () => false,
      ),
      deps.options.usageTimeoutMs,
      () => false,
      lifecycle.signal,
    );
  }

  async function detectKeyRotations(
    targets: readonly Account[] = accounts.filter((account) => !account.disabled),
  ): Promise<boolean> {
    if (stopped) return false;
    let rotated = false;
    await Promise.all(
      targets.map(async (account) => {
        if (stopped) return;
        const resolved = await withDeadline<KeyOutcome>(
          deps.resolveKey(account.id).then(
            (credential): KeyOutcome => ({ ok: true, credential }),
            (): KeyOutcome => ({ ok: false }),
          ),
          deps.options.usageTimeoutMs,
          (): KeyOutcome => ({ ok: false }),
          lifecycle.signal,
        );
        if (stopped || !resolved.ok) return;
        const normalized = normalizeCredential(resolved.credential);
        if (normalized === undefined) {
          keyDigests.set(account.id, null);
          markInvalid(account.id);
          return;
        }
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
    if (stopped) return;
    const now = deps.now();
    const excludeIDs = opts?.excludeIDs;
    const snapshot = accounts.filter((account) => !account.disabled && !excludeIDs?.has(account.id));
    pollingIDs = new Set(snapshot.map((account) => account.id));
    await Promise.all(
      snapshot.map(async (account) => {
        if (stopped) return;
        let revision = revisionOf(account);
        const resolved = await withDeadline<KeyOutcome>(
          deps.resolveKey(account.id).then(
            (credential): KeyOutcome => ({ ok: true, credential }),
            (): KeyOutcome => ({ ok: false }),
          ),
          deps.options.usageTimeoutMs,
          (): KeyOutcome => ({ ok: false }),
          lifecycle.signal,
        );
        if (stopped || !resolved.ok) return;
        const normalized = normalizeCredential(resolved.credential);
        if (normalized === undefined) {
          if (revisionOf(account) !== revision) return;
          keyDigests.set(account.id, null);
          markInvalid(account.id);
          account.checkedAt = now;
          return;
        }
        const digest = keyDigest(normalized.key);
        syncKeyDigest(account, digest);
        // Re-snapshot revision after any rotation reset so this poll does not discard its own fresh read.
        revision = revisionOf(account);
        let result: UsageResult;
        try {
          result = await deps.readUsage(normalized, lifecycle.signal);
        } catch {
          result = { type: "unavailable" };
        }
        if (stopped) return;
        // Discard stale poll results if the key rotated or a newer limit/auth/usage update landed.
        if (!sameDigest(keyDigests.get(account.id), digest)) return;
        if (revisionOf(account) !== revision) return;
        if (result.type === "usage") {
          recordUsage(account, result.usage, now);
        } else if (result.type === "invalid-key") {
          markInvalid(account.id);
          account.checkedAt = now;
        }
      }),
    );
  }

  function refresh(opts?: PollOptions): Promise<void> {
    if (stopped) return Promise.resolve();
    const partial = opts?.excludeIDs !== undefined && opts.excludeIDs.size > 0;
    if (polling !== null) {
      if (partial || !pollingPartial) return polling;
      // A full refresh arrived while a limit-triggered partial poll was running; follow it with a
      // full poll so excluded accounts are not missed.
      const previous = polling;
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
    try {
      await syncAccounts();
    } catch {
      return false;
    }
    if (stopped) return true;
    startupPoll = refresh({ skipSync: true });
    startupWait = null;
    startupWaitDone = false;
    const stored = await deps.loadCurrent().catch(() => undefined);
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
      const cleanup = (): void => {
        if (limit !== undefined) clearTimeout(limit);
        signal?.removeEventListener("abort", handleAbort);
      };
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const handleAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve((onAbort ?? onTimeout)());
      };
      const handleTimeout = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(onTimeout());
      };
      signal?.addEventListener("abort", handleAbort, { once: true });
      limit = setTimeout(handleTimeout, Math.max(0, ms));
      limit.unref?.();
      promise.then(finish, handleTimeout);
    });
  }

  /** Waits for the startup poll at most once per startup, and never longer than the usage timeout. */
  async function awaitStartupUsage(signal?: AbortSignal): Promise<void> {
    if (stopped || signal?.aborted || startupWaitDone) return;
    startupWait ??= withDeadline(
      startupPoll ?? refresh(),
      deps.options.usageTimeoutMs,
      () => undefined,
      lifecycle.signal,
    ).finally(() => {
      startupWaitDone = true;
    });
    if (signal === undefined) {
      await startupWait;
      return;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      void startupWait!.then(done, done);
    });
  }

  /** Runs a switch decision alone so concurrent switches cannot interleave or double-announce. */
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

  function runSideEffect(work: () => Promise<void> | void): Promise<void> {
    return withDeadline(ignoreFailure(work), deps.options.usageTimeoutMs, () => undefined, lifecycle.signal);
  }

  async function switchTo(account: Account, reason: string, cause: string): Promise<void> {
    if (stopped) return;
    const previous = currentAccount()?.label ?? currentLabel;
    current = account.id;
    currentLabel = account.label;
    currentReason = reason;
    lastSwitch = { from: previous, to: account.label, cause, at: deps.now() };
    await runSideEffect(() => deps.saveCurrent(account.id));
    if (stopped) return;
    await runSideEffect(() => deps.activate(account.id));
    if (stopped) return;
    await runSideEffect(() => deps.notify({ label: account.label, reason: cause }));
  }

  /** Frees a response or request body nobody will read. */
  function release(target: { readonly body: ReadableStream | null } | undefined): void {
    try {
      void target?.body?.cancel().catch(() => undefined);
    } catch {
      return;
    }
  }

  function markInvalid(id: string | null): void {
    const account = find(id);
    if (account === undefined) return;
    account.invalidKey = true;
    account.usage = null;
    bumpRevision(account);
  }

  async function keyFor(id: string): Promise<UsageCredential | undefined> {
    let credential: UsageCredential | undefined;
    try {
      credential = await deps.resolveKey(id);
    } catch {
      // A store that failed to answer says nothing about the key itself.
      return undefined;
    }
    const account = find(id);
    const normalized = normalizeCredential(credential);
    if (normalized === undefined) {
      if (account !== undefined) keyDigests.set(account.id, null);
      markInvalid(id);
      return undefined;
    }
    if (account !== undefined) syncKeyDigest(account, keyDigest(normalized.key));
    return normalized;
  }

  interface ResolvedChoice {
    readonly account: Account;
    readonly credential: UsageCredential;
  }

  /** Picks the first eligible candidate whose key resolves, skipping and recording unresolvable ones. */
  async function pickWithKey(tried: Set<string>): Promise<ResolvedChoice | undefined> {
    for (;;) {
      const candidate = pickNext(accounts, deps.now(), tried);
      if (candidate === undefined) return undefined;
      tried.add(candidate.id);
      const credential = await keyFor(candidate.id);
      if (credential !== undefined) return { account: candidate, credential };
    }
  }

  /** Reads usage without letting a slow endpoint hold the request for longer than the budget. */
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
        dispose: readLink.dispose,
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

  /** Per-request memory of a usage endpoint that already ran out its budget once. */
  interface LimitReads {
    slow: boolean;
  }

  /**
   * Applies a 429/402 to one account. Returns the switch cause, or null when a fresh usage read
   * says the account still has headroom in every window (so the limit was not ours and the response
   * should stand).
   */
  async function noteLimit(
    id: string | null,
    response: Response,
    reads: LimitReads,
    requestDigest?: Buffer,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (stopped || signal?.aborted) return null;
    const account = find(id);
    if (account === undefined) return "limit";
    const credential = await keyFor(account.id);
    if (stopped || signal?.aborted) return null;
    if (credential === undefined) {
      if (account.invalidKey) return causeOf(account, { kind: "invalid-key" });
      if (requestDigest !== undefined && !sameDigest(keyDigests.get(account.id), requestDigest)) return "limit";
    } else {
      const digest = keyDigest(credential.key);
      if (requestDigest !== undefined && !sameDigest(digest, requestDigest)) return "limit";
      // Once the endpoint has timed out in this request, the next account would only wait out the same
      // budget before reaching the same cooldown, so it goes there directly.
      const result: UsageResult = reads.slow
        ? { type: "unavailable" }
        : await readUsageBounded(account.id, digest, credential, signal, () => {
            reads.slow = true;
          });
      if (stopped || signal?.aborted) return null;
      if (!sameDigest(keyDigests.get(account.id), digest)) return "limit";
      const settledAt = deps.now();
      if (result.type === "usage") {
        recordUsage(account, result.usage, settledAt);
        const exhausted = exhaustedWindow(result.usage, settledAt);
        if (exhausted !== null) {
          void refresh({ excludeIDs: new Set([account.id]) });
          return causeOf(account, { kind: "exhausted", label: exhausted.label, until: exhausted.until });
        }
        // Real headroom: the limit did not come from a Go window, so the response stands.
        if (!anyWindowLimited(result.usage)) return null;
        // A window is still flagged although its reset has passed; set the account aside like any
        // unexplained limit rather than leaving the request on it.
      }
      if (result.type === "invalid-key") {
        markInvalid(account.id);
        return causeOf(account, { kind: "invalid-key" });
      }
    }
    if (stopped || signal?.aborted) return null;
    const settledAt = deps.now();
    const wait = retryAfterMs(response.headers.get("retry-after"), settledAt);
    const cooldownMs = wait !== null && wait > 0 ? wait : deps.options.fallbackCooldownMs;
    const until = settledAt + cooldownMs;
    account.cooldownUntil = until;
    bumpRevision(account);
    if (!reads.slow) void refresh({ excludeIDs: new Set([account.id]) });
    const state = classify(account, settledAt);
    return isUsable(state) ? causeOf(account, { kind: "cooldown", until }) : causeOf(account, state);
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

  /** Makes the named account current, or returns the refusal to print above the status. */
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

  async function begin(): Promise<void> {
    if (stopped) return;
    await api.init();
    if (stopped) return;
    if (timer === null && deps.options.pollIntervalMs > 0) {
      timer = setInterval(() => {
        if (!stopped) void refresh();
      }, deps.options.pollIntervalMs);
      timer.unref?.();
    }
    if (!stopped) void (startupPoll ?? refresh());
  }

  const api = {
    /** Loads accounts and the persisted current account. Safe to call repeatedly. */
    init(): Promise<void> {
      if (stopped) return ready ?? Promise.resolve();
      if (ready === null) {
        const run = boot().then((ok) => {
          if (!ok && ready === run) ready = null;
        });
        ready = run;
      }
      return ready;
    },

    /** Loads state, then polls usage in the background and keeps polling. */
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
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },

    /** Polls every account now, coalescing with a poll already in flight. */
    refresh(): Promise<void> {
      return refresh();
    },

    /** Synchronous, key-free snapshot of known accounts and their current classification. */
    listAccounts(): readonly AccountSummary[] {
      const now = deps.now();
      return accounts.map((account) => ({
        id: account.id,
        label: account.label,
        state: describeState(classify(account, now), now),
      }));
    },

    /** Text for the `go_accounts` tool; with `label`, makes that account current first. */
    async status(label?: string): Promise<string> {
      await api.init();
      let synced = false;
      try {
        await syncAccounts();
        synced = true;
      } catch {
        synced = false;
      }
      await detectKeyRotations();
      await refreshIfStale(synced);

      const wanted = label === undefined ? undefined : sanitizeLabel(label);
      const refusal = wanted === undefined || wanted === "" ? null : await selectByLabel(wanted);
      const text = statusText();
      return refusal === null ? text : `${refusal}\n\n${text}`;
    },

    /** Puts the current account's key on the request, switching first when it is known to be blocked. */
    async onRequest(input: HttpRequestInput): Promise<void> {
      try {
        const signal = input.request.signal;
        if (stopped || signal.aborted) return;
        const beforeSyncEpoch = syncEpoch;
        await api.init();
        if (stopped || signal.aborted) return;
        const syncedInInit = syncEpoch !== beforeSyncEpoch;
        const tried = new Set<string>();
        let chosen: ResolvedChoice | undefined;

        if (currentAccount() === undefined) {
          if (currentLabel === null) {
            await awaitStartupUsage(signal);
            if (stopped || signal.aborted) return;
          }
          chosen = await serialize(async () => {
            if (stopped || signal.aborted) return undefined;
            // Another request may have picked while this one waited; reuse its choice.
            const existing = currentAccount();
            if (existing !== undefined && usableAsCurrent(existing, deps.now())) {
              tried.add(existing.id);
              const credential = await keyFor(existing.id);
              if (stopped || signal.aborted) return undefined;
              if (credential !== undefined) return { account: existing, credential };
            }
            let next = await pickWithKey(tried);
            if (stopped || signal.aborted) return undefined;
            if (next === undefined) {
              if (await detectKeyRotations(accounts.filter((a) => !a.disabled && !tried.has(a.id)))) {
                if (stopped || signal.aborted) return undefined;
                next = await pickWithKey(tried);
              }
            }
            if (stopped || signal.aborted) return undefined;
            if (next === undefined && !syncedInInit) {
              await syncAccountsBounded();
              if (stopped || signal.aborted) return undefined;
              const afterSync = currentAccount();
              if (afterSync !== undefined && !tried.has(afterSync.id)) {
                const afterState = classify(afterSync, deps.now());
                if (isUsable(afterState)) {
                  tried.add(afterSync.id);
                  const credential = await keyFor(afterSync.id);
                  if (stopped || signal.aborted) return undefined;
                  if (credential !== undefined) {
                    currentReason = afterState.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
                    return { account: afterSync, credential };
                  }
                }
              }
              next = await pickWithKey(tried);
            }
            if (stopped || signal.aborted || next === undefined) return undefined;
            if (existing !== undefined) {
              const state = classify(existing, deps.now());
              const cause = isUsable(state) ? `${existing.label} key unavailable` : causeOf(existing, state);
              await switchTo(next.account, `switched: ${cause}`, cause);
            } else if (currentLabel !== null) {
              const cause = `${currentLabel} removed`;
              await switchTo(next.account, `switched: ${cause}`, cause);
            } else {
              const reason = startupReason(next.account, deps.now());
              await switchTo(next.account, reason, reason);
            }
            return next;
          });
        } else {
          const initial = currentAccount()!;
          const state = classify(initial, deps.now());
          if (isUsable(state)) {
            tried.add(initial.id);
            const beforeCheckedAt = initial.checkedAt;
            const credential = await keyFor(initial.id);
            if (stopped || signal.aborted) return;
            if (credential !== undefined) {
              const rotated = beforeCheckedAt !== null && initial.checkedAt === null;
              if (current === initial.id) {
                currentReason = !rotated && state.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
              }
              chosen = { account: initial, credential };
            }
          }
          if (chosen === undefined) {
            chosen = await serialize(async () => {
              if (stopped || signal.aborted) return undefined;
              const active = currentAccount();
              if (active !== undefined && !tried.has(active.id)) {
                if (!usableAsCurrent(active, deps.now()) && !active.disabled) {
                  await detectKeyRotations([active]);
                  if (stopped || signal.aborted) return undefined;
                }
                const activeState = classify(active, deps.now());
                if (isUsable(activeState)) {
                  tried.add(active.id);
                  const beforeCheckedAt = active.checkedAt;
                  const credential = await keyFor(active.id);
                  if (stopped || signal.aborted) return undefined;
                  if (credential !== undefined) {
                    const rotated = beforeCheckedAt !== null && active.checkedAt === null;
                    currentReason = !rotated && activeState.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
                    return { account: active, credential };
                  }
                }
              }
              let next = await pickWithKey(tried);
              if (stopped || signal.aborted) return undefined;
              if (next === undefined) {
                if (await detectKeyRotations(accounts.filter((a) => !a.disabled && !tried.has(a.id)))) {
                  if (stopped || signal.aborted) return undefined;
                  next = await pickWithKey(tried);
                }
              }
              if (stopped || signal.aborted) return undefined;
              if (next === undefined && !syncedInInit) {
                await syncAccountsBounded();
                if (stopped || signal.aborted) return undefined;
                const afterSync = currentAccount();
                if (afterSync !== undefined && !tried.has(afterSync.id)) {
                  const afterState = classify(afterSync, deps.now());
                  if (isUsable(afterState)) {
                    tried.add(afterSync.id);
                    const credential = await keyFor(afterSync.id);
                    if (stopped || signal.aborted) return undefined;
                    if (credential !== undefined) {
                      currentReason = afterState.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
                      return { account: afterSync, credential };
                    }
                  }
                }
                next = await pickWithKey(tried);
              }
              if (stopped || signal.aborted || next === undefined) return undefined;
              const failed = active ?? initial;
              const failedState = classify(failed, deps.now());
              const cause =
                active === undefined && currentLabel !== null
                  ? `${currentLabel} removed`
                  : isUsable(failedState)
                    ? `${failed.label} key unavailable`
                    : causeOf(failed, failedState);
              await switchTo(next.account, `switched: ${cause}`, cause);
              return next;
            });
          }
        }

        if (stopped || signal.aborted || chosen === undefined) return;
        const replaced = withKey(input.request, chosen.credential);
        requests.set(replaced, {
          accountID: chosen.account.id,
          digest: keyDigest(chosen.credential.key),
          tried,
          template: replaced.body === null ? undefined : cloneRequest(replaced),
        });
        input.request = replaced;
      } catch {
        return;
      }
    },

    /** Drops recorded state for a request that never reached `onResponse`, freeing any cloned body. */
    releaseRequest(request: Request): void {
      const state = requests.get(request);
      if (state === undefined) return;
      requests.delete(request);
      release(state.template);
    },

    /**
     * Retries a limit or auth failure with the next account inside the same hook call. The first
     * response stands when no account is left to try.
     */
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
          if (stopped || signal.aborted) return;
          await api.init();
          if (stopped || signal.aborted) return;
          base = state?.template ?? cloneRequest(input.request);
          if (base === undefined) return;
          let accountID = state?.accountID ?? current;
          let digest = state?.digest;
          const tried = new Set<string>(state?.tried ?? (accountID === null ? [] : [accountID]));
          const reads: LimitReads = { slow: false };
          let synced = false;

          for (;;) {
            if (stopped || signal.aborted) return;
            let cause: string;
            if (response.status === 403) {
              if (response !== first) input.response = response;
              return;
            }
            if (response.status === 401) {
              if (digest === undefined || (accountID !== null && sameDigest(keyDigests.get(accountID), digest))) {
                markInvalid(accountID);
              }
              const failed = find(accountID);
              cause = failed === undefined ? "limit" : causeOf(failed, { kind: "invalid-key" });
            } else if (response.status === 429 || response.status === 402) {
              const limitCause = await noteLimit(accountID, response, reads, digest, signal);
              if (stopped || signal.aborted) return;
              if (limitCause === null) {
                if (response !== first) input.response = response;
                return;
              }
              cause = limitCause;
            } else {
              if (response !== first) input.response = response;
              return;
            }

            if (stopped || signal.aborted) return;
            const chosen = await serialize(async (): Promise<ResolvedChoice | undefined> => {
              if (stopped || signal.aborted) return undefined;
              const now = deps.now();
              const active = currentAccount();
              let activeFailed = false;
              if (
                active !== undefined &&
                active.id !== accountID &&
                !tried.has(active.id) &&
                usableAsCurrent(active, now)
              ) {
                tried.add(active.id);
                const credential = await keyFor(active.id);
                if (stopped || signal.aborted) return undefined;
                if (credential !== undefined) return { account: active, credential };
                activeFailed = true;
              }
              await detectKeyRotations(accounts.filter((a) => !a.disabled && !tried.has(a.id)));
              if (stopped || signal.aborted) return undefined;
              let next = await pickWithKey(tried);
              if (stopped || signal.aborted) return undefined;
              if (next === undefined && !synced) {
                synced = true;
                await syncAccountsBounded();
                if (stopped || signal.aborted) return undefined;
                next = await pickWithKey(tried);
              }
              if (stopped || signal.aborted || next === undefined) return undefined;
              let switchCause = cause;
              if (activeFailed && active !== undefined) {
                const failedState = classify(active, deps.now());
                switchCause = isUsable(failedState)
                  ? `${active.label} key unavailable`
                  : causeOf(active, failedState);
              }
              await switchTo(next.account, `switched: ${switchCause}`, switchCause);
              return next;
            });
            if (stopped || signal.aborted || chosen === undefined) return;

            const template = cloneRequest(base);
            if (template === undefined) return;
            const superseded = response;
            response = await (input.fetch ?? deps.fetch)(withKey(template, chosen.credential, "manual"));
            if (superseded !== first) release(superseded);
            accountID = chosen.account.id;
            digest = keyDigest(chosen.credential.key);
          }
        } finally {
          requests.delete(input.request);
          release(base ?? state?.template);
          if (input.response !== first) release(first);
          if (response !== first && input.response !== response) release(response);
        }
      } catch {
        return;
      }
    },

    /**
     * Tells OpenCode not to retry a limit when no account could carry the request anyway. A merely
     * cooling-down account, or one whose usage nobody has read, keeps OpenCode's own retry alive.
     */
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
