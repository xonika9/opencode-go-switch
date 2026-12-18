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
} from "./select.ts";
import { formatAmbiguousLabel, formatRefusal, formatStatus, formatUnknownLabel } from "./status.ts";
import type { LastSwitch } from "./status.ts";
import { createAccount } from "./types.ts";
import type { Account, AccountInfo, Usage } from "./types.ts";
import type { UsageCredential, UsageResult } from "./usage.ts";
import { retryAfterMs } from "./usage.ts";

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

export interface SwitcherDeps {
  readonly now: () => number;
  readonly loadAccounts: () => Promise<readonly AccountInfo[]>;
  readonly resolveKey: (accountID: string) => Promise<UsageCredential | undefined>;
  readonly readUsage: (credential: UsageCredential) => Promise<UsageResult>;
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
  tried: Set<string>;
  /** Unread copy of the body, taken before OpenCode sends the request. */
  template: Request | undefined;
}

type IntervalHandle = ReturnType<typeof setInterval> & { unref?: () => void };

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

/**
 * Puts the key on the request in whichever header the caller already uses, so the provider keeps
 * accepting it and no other account's key stays behind. A request with none of them gets an
 * authorization header.
 */
function withKey(request: Request, key: string, redirect?: RequestRedirect): Request {
  const headers = new Headers(request.headers);
  const used = KEY_HEADERS.filter((name) => headers.has(name));
  for (const name of used) headers.set(name, key);
  if (used.length === 0 || headers.has("authorization")) headers.set("authorization", `Bearer ${key}`);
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
  let syncEpoch = 0;
  let appliedSyncEpoch = 0;
  const limitUsageReads = new Map<string, Promise<UsageResult>>();
  const requests = new WeakMap<Request, RequestState>();
  const revisions = new WeakMap<Account, number>();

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

  async function syncAccounts(): Promise<void> {
    const epoch = ++syncEpoch;
    const infos = await deps.loadAccounts();
    if (epoch < appliedSyncEpoch) return;
    appliedSyncEpoch = epoch;
    const previous = new Map(accounts.map((account) => [account.id, account] as const));
    const next = new Map<string, Account>();
    for (const info of infos) {
      const existing = next.get(info.id);
      if (existing !== undefined) {
        existing.label = info.label;
        existing.disabled = info.disabled;
        continue;
      }
      const before = previous.get(info.id);
      if (before === undefined) {
        next.set(info.id, createAccount(info));
      } else {
        before.label = info.label;
        before.disabled = info.disabled;
        next.set(info.id, before);
      }
    }
    accounts = [...next.values()];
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
    );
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
    if (!opts?.skipSync) {
      const synced = await syncAccountsBounded();
      if (!synced) return;
    }
    const now = deps.now();
    const excludeIDs = opts?.excludeIDs;
    const snapshot = accounts.filter((account) => !account.disabled && !excludeIDs?.has(account.id));
    pollingIDs = new Set(snapshot.map((account) => account.id));
    await Promise.all(
      snapshot.map(async (account) => {
        const revision = revisionOf(account);
        const resolved = await withDeadline<KeyOutcome>(
          deps.resolveKey(account.id).then(
            (credential): KeyOutcome => ({ ok: true, credential }),
            (): KeyOutcome => ({ ok: false }),
          ),
          deps.options.usageTimeoutMs,
          (): KeyOutcome => ({ ok: false }),
        );
        if (!resolved.ok) return;
        const credential = resolved.credential;
        if (credential === undefined || credential.key === "") {
          if (revisionOf(account) !== revision) return;
          account.invalidKey = true;
          account.checkedAt = now;
          bumpRevision(account);
          return;
        }
        let result: UsageResult;
        try {
          result = await deps.readUsage(credential);
        } catch {
          result = { type: "unavailable" };
        }
        // Discard stale poll results if a newer limit, auth failure, or usage read already updated this account.
        if (revisionOf(account) !== revision) return;
        if (result.type === "usage") {
          recordUsage(account, result.usage, now);
        } else if (result.type === "invalid-key") {
          account.invalidKey = true;
          account.checkedAt = now;
          bumpRevision(account);
        }
      }),
    );
  }

  function refresh(opts?: PollOptions): Promise<void> {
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
    try {
      await syncAccounts();
    } catch {
      return false;
    }
    startupPoll = refresh({ skipSync: true });
    startupWait = null;
    startupWaitDone = false;
    const stored = await deps.loadCurrent().catch(() => undefined);
    const restored = stored === undefined || current !== null ? undefined : find(stored);
    if (restored !== undefined) {
      current = restored.id;
      currentLabel = restored.label;
      currentReason = RESTORED;
    }
    return true;
  }

  function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
    return new Promise<T>((resolve) => {
      let settled = false;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        if (limit !== undefined) clearTimeout(limit);
        resolve(value);
      };
      limit = setTimeout(() => finish(onTimeout()), Math.max(0, ms));
      promise.then(finish, () => finish(onTimeout()));
    });
  }

  /** Waits for the startup poll at most once per startup, and never longer than the usage timeout. */
  function awaitStartupUsage(): Promise<void> {
    if (startupWaitDone) return Promise.resolve();
    startupWait ??= withDeadline(startupPoll ?? refresh(), deps.options.usageTimeoutMs, () => undefined).finally(
      () => {
        startupWaitDone = true;
      },
    );
    return startupWait;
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
    return withDeadline(ignoreFailure(work), deps.options.usageTimeoutMs, () => undefined);
  }

  async function switchTo(account: Account, reason: string, cause: string): Promise<void> {
    const previous = currentAccount()?.label ?? currentLabel;
    current = account.id;
    currentLabel = account.label;
    currentReason = reason;
    lastSwitch = { from: previous, to: account.label, cause, at: deps.now() };
    await runSideEffect(() => deps.saveCurrent(account.id));
    await runSideEffect(() => deps.activate(account.id));
    await runSideEffect(() => deps.notify({ label: account.label, reason: cause }));
  }

  /** Frees the body of a retry response nobody will read. */
  function release(response: Response): void {
    void response.body?.cancel().catch(() => undefined);
  }

  function markInvalid(id: string | null): void {
    const account = find(id);
    if (account === undefined) return;
    account.invalidKey = true;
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
    if (credential === undefined || credential.key === "") {
      markInvalid(id);
      return undefined;
    }
    return credential;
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
  function readUsageBounded(
    accountID: string,
    credential: UsageCredential,
    onTimeout: () => void,
  ): Promise<UsageResult> {
    let pending = limitUsageReads.get(accountID);
    if (pending === undefined) {
      let raw: Promise<UsageResult>;
      try {
        raw = deps.readUsage(credential);
      } catch {
        raw = Promise.resolve({ type: "unavailable" });
      }
      pending = raw
        .catch((): UsageResult => ({ type: "unavailable" }))
        .finally(() => {
          if (limitUsageReads.get(accountID) === pending) limitUsageReads.delete(accountID);
        });
      limitUsageReads.set(accountID, pending);
    }
    return withDeadline(pending, deps.options.limitUsageBudgetMs, () => {
      if (limitUsageReads.get(accountID) === pending) limitUsageReads.delete(accountID);
      onTimeout();
      return { type: "unavailable" };
    });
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
  async function noteLimit(id: string | null, response: Response, reads: LimitReads): Promise<string | null> {
    const account = find(id);
    if (account === undefined) return "limit";
    const credential = await keyFor(account.id);
    if (credential === undefined) {
      if (account.invalidKey) return causeOf(account, { kind: "invalid-key" });
    } else {
      // Once the endpoint has timed out in this request, the next account would only wait out the same
      // budget before reaching the same cooldown, so it goes there directly.
      const result: UsageResult = reads.slow
        ? { type: "unavailable" }
        : await readUsageBounded(account.id, credential, () => {
            reads.slow = true;
          });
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
        account.invalidKey = true;
        bumpRevision(account);
        return causeOf(account, { kind: "invalid-key" });
      }
    }
    const settledAt = deps.now();
    const wait = retryAfterMs(response.headers.get("retry-after"), settledAt);
    const cooldownMs = wait !== null && wait > 0 ? wait : deps.options.fallbackCooldownMs;
    const until = settledAt + cooldownMs;
    account.cooldownUntil = until;
    bumpRevision(account);
    void refresh({ excludeIDs: new Set([account.id]) });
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
    await api.init();
    if (timer === null && deps.options.pollIntervalMs > 0) {
      timer = setInterval(() => {
        void refresh();
      }, deps.options.pollIntervalMs);
      timer.unref?.();
    }
    void (startupPoll ?? refresh());
  }

  const api = {
    /** Loads accounts and the persisted current account. Safe to call repeatedly. */
    init(): Promise<void> {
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
      starting ??= begin();
      return starting;
    },

    async stop(): Promise<void> {
      await starting?.catch(() => undefined);
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },

    /** Polls every account now, coalescing with a poll already in flight. */
    refresh(): Promise<void> {
      return refresh();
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
      await refreshIfStale(synced);

      const wanted = label?.trim();
      const refusal = wanted === undefined || wanted === "" ? null : await selectByLabel(wanted);
      const text = statusText();
      return refusal === null ? text : `${refusal}\n\n${text}`;
    },

    /** Puts the current account's key on the request, switching first when it is known to be blocked. */
    async onRequest(input: HttpRequestInput): Promise<void> {
      try {
        const beforeSyncEpoch = syncEpoch;
        await api.init();
        const syncedInInit = syncEpoch !== beforeSyncEpoch;
        const tried = new Set<string>();
        let chosen: ResolvedChoice | undefined;

        if (currentAccount() === undefined) {
          if (currentLabel === null) await awaitStartupUsage();
          chosen = await serialize(async () => {
            // Another request may have picked while this one waited; reuse its choice.
            const existing = currentAccount();
            if (existing !== undefined && usableAsCurrent(existing, deps.now())) {
              tried.add(existing.id);
              const credential = await keyFor(existing.id);
              if (credential !== undefined) return { account: existing, credential };
            }
            let next = await pickWithKey(tried);
            if (next === undefined && !syncedInInit) {
              await syncAccountsBounded();
              const afterSync = currentAccount();
              if (afterSync !== undefined && !tried.has(afterSync.id)) {
                const afterState = classify(afterSync, deps.now());
                if (isUsable(afterState)) {
                  tried.add(afterSync.id);
                  const credential = await keyFor(afterSync.id);
                  if (credential !== undefined) {
                    currentReason = afterState.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
                    return { account: afterSync, credential };
                  }
                }
              }
              next = await pickWithKey(tried);
            }
            if (next === undefined) return undefined;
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
            const credential = await keyFor(initial.id);
            if (credential !== undefined) {
              if (current === initial.id) {
                currentReason = state.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
              }
              chosen = { account: initial, credential };
            }
          }
          if (chosen === undefined) {
            chosen = await serialize(async () => {
              const now = deps.now();
              const active = currentAccount();
              if (active !== undefined && !tried.has(active.id) && usableAsCurrent(active, now)) {
                tried.add(active.id);
                const credential = await keyFor(active.id);
                if (credential !== undefined) return { account: active, credential };
              }
              let next = await pickWithKey(tried);
              if (next === undefined && !syncedInInit) {
                await syncAccountsBounded();
                const afterSync = currentAccount();
                if (afterSync !== undefined && !tried.has(afterSync.id)) {
                  const afterState = classify(afterSync, deps.now());
                  if (isUsable(afterState)) {
                    tried.add(afterSync.id);
                    const credential = await keyFor(afterSync.id);
                    if (credential !== undefined) {
                      currentReason = afterState.kind === "eligible" ? STICKY : STICKY_UNKNOWN;
                      return { account: afterSync, credential };
                    }
                  }
                }
                next = await pickWithKey(tried);
              }
              if (next === undefined) return undefined;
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

        if (chosen === undefined) return;
        const replaced = withKey(input.request, chosen.credential.key);
        requests.set(replaced, {
          accountID: chosen.account.id,
          tried,
          template: replaced.body === null ? undefined : cloneRequest(replaced),
        });
        input.request = replaced;
      } catch {
        return;
      }
    },

    /**
     * Retries a limit or auth failure with the next account inside the same hook call. The first
     * response stands when no account is left to try.
     */
    async onResponse(input: HttpResponseInput): Promise<void> {
      const first = input.response;
      let response = first;
      try {
        await api.init();
        const state = requests.get(input.request);
        try {
          const base = state?.template ?? cloneRequest(input.request);
          if (base === undefined) return;
          let accountID = state?.accountID ?? current;
          const tried = new Set<string>(state?.tried ?? (accountID === null ? [] : [accountID]));
          const reads: LimitReads = { slow: false };
          let synced = false;

          for (;;) {
            let cause: string;
            if (response.status === 403) {
              if (response !== first) input.response = response;
              return;
            }
            if (response.status === 401) {
              markInvalid(accountID);
              const failed = find(accountID);
              cause = failed === undefined ? "limit" : causeOf(failed, { kind: "invalid-key" });
            } else if (response.status === 429 || response.status === 402) {
              const limitCause = await noteLimit(accountID, response, reads);
              if (limitCause === null) {
                if (response !== first) input.response = response;
                return;
              }
              cause = limitCause;
            } else {
              if (response !== first) input.response = response;
              return;
            }

            const chosen = await serialize(async (): Promise<ResolvedChoice | undefined> => {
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
                if (credential !== undefined) return { account: active, credential };
                activeFailed = true;
              }
              let next = await pickWithKey(tried);
              if (next === undefined && !synced) {
                synced = true;
                await syncAccountsBounded();
                next = await pickWithKey(tried);
              }
              if (next === undefined) return undefined;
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
            if (chosen === undefined) return;

            const template = cloneRequest(base);
            if (template === undefined) return;
            const superseded = response;
            response = await (input.fetch ?? deps.fetch)(withKey(template, chosen.credential.key, "manual"));
            if (superseded !== first) release(superseded);
            accountID = chosen.account.id;
          }
        } finally {
          requests.delete(input.request);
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
        await api.init();
        const status = input.error.status;
        if (status !== 429 && status !== 402) return;
        if (accounts.length === 0) return;
        if (!input.decision.retry) return;
        const delay = Math.max(0, Number.isFinite(input.decision.delay) ? input.decision.delay : 0);
        const at = deps.now() + delay;
        if (accounts.every((account) => confirmedOut(account, at))) input.decision = { retry: false };
      } catch {
        return;
      }
    },
  };

  return api;
}

export type Switcher = ReturnType<typeof createSwitcher>;
