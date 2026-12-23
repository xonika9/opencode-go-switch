import { expect } from "bun:test";
import { createSwitcher } from "../src/switcher.js";
import type { Switcher, SwitcherOptions } from "../src/switcher.js";
import { createAccount } from "../src/types.js";
import type { Account, AccountInfo, Usage, UsageWindow } from "../src/types.js";
import type { CredentialMetadata, UsageCredential, UsageResult } from "../src/usage.js";

export const T0 = Date.parse("2026-11-18T12:00:00.000Z");
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function account(id: string, label: string, value: Usage | null = null): Account {
  const created = createAccount({ id, label, disabled: false });
  created.usage = value;
  return created;
}

export function expectNoSecrets(secrets: readonly string[], ...values: readonly unknown[]): void {
  for (const value of values) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
  }
}

export function win(percent: number, resetsAt: number | string | null = null): UsageWindow {
  const reset = typeof resetsAt === "string" ? Date.parse(resetsAt) : resetsAt;
  return { percent, limited: percent >= 100, resetsAt: reset };
}

export function usage(input: {
  rolling?: UsageWindow;
  weekly?: UsageWindow;
  monthly?: UsageWindow;
}): Usage {
  return {
    rolling: input.rolling ?? win(0),
    weekly: input.weekly ?? win(0),
    monthly: input.monthly ?? win(0),
  };
}

export function jsonRequest(
  header: "x-api-key" | "authorization" | "both" = "authorization",
  signal?: AbortSignal,
): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (header === "authorization" || header === "both") headers["authorization"] = "Bearer opencode-managed";
  if (header === "x-api-key" || header === "both") headers["x-api-key"] = "opencode-managed";
  return new Request("https://opencode.ai/zen/go/v1/messages", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    signal,
  });
}

export function keyOf(headers: Headers): string | null {
  const direct = headers.get("x-api-key");
  if (direct !== null) return direct;
  const authorization = headers.get("authorization");
  if (authorization === null) return null;
  return authorization.replace(/^Bearer\s+/i, "");
}

export interface FakeAccount {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  readonly disabled?: boolean;
  readonly metadata?: CredentialMetadata;
}

export interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly key: string | null;
  readonly headers: Headers;
  readonly body: string;
  readonly redirect: RequestRedirect;
}

export interface Notification {
  readonly label: string;
  readonly reason: string;
}

export interface HarnessOptions {
  readonly accounts: readonly FakeAccount[];
  readonly usage?: Readonly<Record<string, UsageResult>>;
  readonly stored?: string;
  readonly options?: Partial<SwitcherOptions>;
  readonly activateFails?: boolean | string;
  readonly usageThrows?: boolean | string;
  readonly usageStalls?: readonly string[];
  readonly usageDelayMs?: Readonly<Record<string, number>>;
  readonly onReadUsage?: (accountID: string) => void | Promise<void>;
  readonly loadAccountsDelayMs?: number;
  readonly unresolvable?: readonly string[];
  readonly resolveThrows?: boolean | string;
  readonly saveCurrentThrows?: boolean | string;
  readonly onSaveCurrent?: (accountID: string) => void | Promise<void>;
  readonly onActivate?: (accountID: string) => void | Promise<void>;
  readonly onNotify?: (event: Notification) => void | Promise<void>;
  readonly loadAccountsThrows?: boolean;
  readonly loadCurrent?: () => Promise<string | undefined>;
  readonly loadAccounts?: (fallback: () => readonly AccountInfo[]) => Promise<readonly AccountInfo[]>;
  readonly resolveKey?: (
    accountID: string,
    fallback: () => UsageCredential | undefined,
  ) => Promise<UsageCredential | undefined>;
  readonly readUsage?: (accountID: string, fallback: () => UsageResult) => Promise<UsageResult>;
  readonly notifyThrows?: boolean | string;
  readonly fetchThrows?: boolean | string;
  readonly respond?: (request: Request) => Response | Promise<Response>;
}

export interface Harness {
  readonly switcher: Switcher;
  readonly sent: SentRequest[];
  readonly activated: string[];
  readonly notifications: Notification[];
  readonly saved: string[];
  readonly reads: string[];
  loadCount(): number;
  readonly readSignals: Array<{ readonly accountID: string; readonly signal: AbortSignal | undefined }>;
  stored(): string | undefined;
  setUsage(accountID: string, result: UsageResult): void;
  setStall(accountID: string, stalled: boolean): void;
  setNow(value: number): void;
  now(): number;
  addAccount(account: FakeAccount): void;
  removeAccount(accountID: string): void;
  setUnresolvable(accountID: string, value: boolean): void;
  setResolveThrowsFor(accountID: string, value: boolean): void;
  setDisabled(accountID: string, disabled: boolean): void;
  setKey(accountID: string, key: string | undefined, metadata?: CredentialMetadata): void;
  setLoadAccountsThrows(throws: boolean): void;
}

export function createHarness(input: HarnessOptions): Harness {
  const accounts = input.accounts.map((account) => ({ ...account }));
  const credentials = new Map<string, UsageCredential>(
    accounts.map((account) => [
      account.id,
      account.metadata === undefined ? { key: account.key } : { key: account.key, metadata: account.metadata },
    ]),
  );
  const unresolvable = new Set<string>(input.unresolvable ?? []);
  const resolveThrowsFor = new Set<string>();
  const usageResults = new Map<string, UsageResult>(Object.entries(input.usage ?? {}));
  const stalled = new Set<string>(input.usageStalls ?? []);
  const sent: SentRequest[] = [];
  const activated: string[] = [];
  const notifications: Notification[] = [];
  const saved: string[] = [];
  const reads: string[] = [];
  let loads = 0;
  const readSignals: Array<{ readonly accountID: string; readonly signal: AbortSignal | undefined }> = [];
  let stored: string | undefined = input.stored;
  let now = T0;
  let loadAccountsThrows = input.loadAccountsThrows === true;

  const failure = (flag: boolean | string | undefined, fallback: string): string | null =>
    flag === undefined || flag === false ? null : typeof flag === "string" ? flag : fallback;

  const byKey = (key: string): FakeAccount | undefined =>
    accounts.find((account) => account.key === key);

  const defaultAccounts = (): readonly AccountInfo[] =>
    accounts.map((account) => ({
      id: account.id,
      label: account.label,
      disabled: account.disabled === true,
    }));

  const switcher = createSwitcher({
    now: () => now,
    options: {
      pollIntervalMs: 60_000,
      fallbackCooldownMs: 15 * MINUTE,
      usageTimeoutMs: 100,
      limitUsageBudgetMs: 2_000,
      version: "1.0.0",
      connectHint: "Connect one in the test host.",
      ...input.options,
    },
    loadAccounts: async () => {
      loads += 1;
      if ((input.loadAccountsDelayMs ?? 0) > 0) {
        await new Promise((resolve) => setTimeout(resolve, input.loadAccountsDelayMs));
      }
      if (loadAccountsThrows) throw new Error("account store unavailable");
      if (input.loadAccounts !== undefined) return await input.loadAccounts(defaultAccounts);
      return defaultAccounts();
    },
    resolveKey: async (accountID) => {
      const error = failure(input.resolveThrows, "credential store exploded");
      if (error !== null || resolveThrowsFor.has(accountID)) {
        throw new Error(error ?? "credential store exploded");
      }
      const fallback = (): UsageCredential | undefined => {
        if (unresolvable.has(accountID)) return undefined;
        return credentials.get(accountID);
      };
      if (input.resolveKey !== undefined) return await input.resolveKey(accountID, fallback);
      return fallback();
    },
    readUsage: async (credential, signal) => {
      const error = failure(input.usageThrows, "usage endpoint exploded");
      if (error !== null) throw new Error(error);
      const account = byKey(credential.key);
      if (account === undefined) return { type: "unavailable" };
      reads.push(account.id);
      readSignals.push({ accountID: account.id, signal });
      if (input.onReadUsage !== undefined) await input.onReadUsage(account.id);
      if (input.readUsage !== undefined) {
        return await input.readUsage(account.id, () => usageResults.get(account.id) ?? { type: "unavailable" });
      }
      if (stalled.has(account.id)) {
        return await new Promise<UsageResult>((resolve) => {
          if (signal?.aborted) {
            resolve({ type: "unavailable" });
            return;
          }
          signal?.addEventListener("abort", () => resolve({ type: "unavailable" }), { once: true });
        });
      }
      const delay = input.usageDelayMs?.[account.id] ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return usageResults.get(account.id) ?? { type: "unavailable" };
    },
    activate: async (accountID) => {
      await input.onActivate?.(accountID);
      const error = failure(input.activateFails, "activation refused");
      if (error !== null) throw new Error(error);
      activated.push(accountID);
    },
    loadCurrent: input.loadCurrent ?? (async () => stored),
    saveCurrent: async (accountID) => {
      await input.onSaveCurrent?.(accountID);
      const error = failure(input.saveCurrentThrows, "storage write exploded");
      if (error !== null) throw new Error(error);
      stored = accountID;
      saved.push(accountID);
    },
    notify: async (event) => {
      await input.onNotify?.(event);
      notifications.push({ label: event.label, reason: event.reason });
      const error = failure(input.notifyThrows, "notification exploded");
      if (error !== null) throw new Error(error);
    },
    fetch: async (request) => {
      const error = failure(input.fetchThrows, "fetch exploded");
      if (error !== null) throw new Error(error);
      const copy = request.clone();
      sent.push({
        url: request.url,
        method: request.method,
        key: keyOf(request.headers),
        headers: new Headers(request.headers),
        body: await copy.text(),
        redirect: request.redirect,
      });
      return (await input.respond?.(request)) ?? new Response("ok", { status: 200 });
    },
  });

  return {
    switcher,
    sent,
    activated,
    notifications,
    saved,
    reads,
    loadCount: () => loads,
    readSignals,
    stored: () => stored,
    setUsage: (accountID, result) => usageResults.set(accountID, result),
    setStall: (accountID, isStalled) => {
      if (isStalled) stalled.add(accountID);
      else stalled.delete(accountID);
    },
    setNow: (value) => {
      now = value;
    },
    now: () => now,
    addAccount: (account) => {
      accounts.push({ ...account });
      credentials.set(
        account.id,
        account.metadata === undefined ? { key: account.key } : { key: account.key, metadata: account.metadata },
      );
    },
    setKey: (accountID, key, metadata) => {
      if (key === undefined) {
        credentials.delete(accountID);
        return;
      }
      const account = accounts.find((entry) => entry.id === accountID);
      if (account !== undefined) {
        account.key = key;
        if (metadata !== undefined) account.metadata = metadata;
      }
      const existing = credentials.get(accountID);
      const nextMetadata = metadata === undefined ? existing?.metadata : metadata;
      credentials.set(accountID, nextMetadata === undefined ? { key } : { key, metadata: nextMetadata });
    },
    removeAccount: (accountID) => {
      const index = accounts.findIndex((account) => account.id === accountID);
      if (index !== -1) accounts.splice(index, 1);
      credentials.delete(accountID);
    },
    setUnresolvable: (accountID, value) => {
      if (value) unresolvable.add(accountID);
      else unresolvable.delete(accountID);
    },
    setResolveThrowsFor: (accountID, value) => {
      if (value) resolveThrowsFor.add(accountID);
      else resolveThrowsFor.delete(accountID);
    },
    setDisabled: (accountID, disabled) => {
      const account = accounts.find((entry) => entry.id === accountID);
      if (account !== undefined) account.disabled = disabled;
    },
    setLoadAccountsThrows: (throws) => {
      loadAccountsThrows = throws;
    },
  };
}
