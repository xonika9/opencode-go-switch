import { DEFAULT_USAGE_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./defaults.js";
import type { Usage, UsageWindow } from "./types.js";

const USAGE_PATH = "/zen/go/v1/usage";

export const DEFAULT_USAGE_URL = `https://opencode.ai${USAGE_PATH}`;
export const MAX_USAGE_BYTES = 64 * 1024;
export const ORG_HEADER = "x-opencode-org-id";

const RAW_ORG_CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f]/;
const ORG_CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** Maximum timestamp `Date#toISOString()` accepts without throwing `RangeError`. */
const MAX_DATE_MS = 8_640_000_000_000_000;

const MAX_RETRY_AFTER_MS = 30 * 24 * 60 * 60 * 1_000;

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;
const DELAY_SECONDS = /^\d+$/;
/** Matches RFC 9110 HTTP-date prefixes (IMF-fixdate, RFC 850, asctime) so numeric strings never reach `Date.parse`. */
const HTTP_DATE_PREFIX = /^[A-Za-z]{3,9},?\s/;

export type UsageResult =
  | { readonly type: "usage"; readonly usage: Usage }
  | { readonly type: "invalid-key" }
  | { readonly type: "unavailable" };

const unavailable: UsageResult = { type: "unavailable" };

export type CredentialMetadata = Readonly<Record<string, unknown>>;

export interface UsageCredential {
  readonly key: string;
  readonly metadata?: CredentialMetadata | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isValidReset(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_DATE_MS;
}

function parseWindow(value: unknown): UsageWindow | null {
  const window = asRecord(value);
  if (window === null) return null;
  if (window.status !== "ok" && window.status !== "rate-limited") return null;
  const percent = window.percent;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) return null;
  let resetsAt: number | null = null;
  if (typeof window.resetsAt === "string") {
    const raw = window.resetsAt.trim();
    if (ISO_DATE_PREFIX.test(raw)) {
      const parsed = Date.parse(raw);
      if (isValidReset(parsed)) resetsAt = parsed;
    }
  } else if (typeof window.resetsAt === "number" && isValidReset(window.resetsAt)) {
    resetsAt = window.resetsAt;
  }
  return {
    percent,
    limited: window.status === "rate-limited" || percent >= 100,
    resetsAt,
  };
}

/**
 * Tolerant parser for the undocumented usage payload. Any shape we do not understand becomes "unknown",
 * never a guess; extra fields are ignored.
 */
export function parseUsage(input: unknown): Usage | null {
  const root = asRecord(input);
  if (root === null) return null;
  const usage = asRecord(root.usage);
  if (usage === null) return null;
  const rolling = parseWindow(usage.rolling);
  const weekly = parseWindow(usage.weekly);
  const monthly = parseWindow(usage.monthly);
  if (rolling === null || weekly === null || monthly === null) return null;
  return { rolling, weekly, monthly };
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchUsageOptions {
  readonly fetch: FetchLike;
  readonly url: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

type TimeoutHandle = ReturnType<typeof setTimeout> & { unref?: () => void };

function parseSafeHttpsUrl(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed;
}

function usageUrl(credential: UsageCredential, configuredUrl: string): string | null {
  const server = credential.metadata?.server;
  if (server !== undefined && server !== null) {
    if (typeof server !== "string") return null;
    const trimmed = server.trim();
    if (trimmed !== "") {
      const serverUrl = parseSafeHttpsUrl(trimmed);
      if (serverUrl === null) return null;
      return `${serverUrl.origin}${USAGE_PATH}`;
    }
  }
  const parsed = parseSafeHttpsUrl(configuredUrl.trim());
  return parsed === null ? null : parsed.toString();
}

function normalizeTimeoutMs(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_USAGE_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(value)));
}

export function cancelBody(body: ReadableStream | null | undefined): void {
  if (body == null) return;
  try {
    void body.cancel().catch(() => undefined);
  } catch {
    return;
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => undefined);
  } catch {
    return;
  }
}

async function readCapped(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) {
    cancelBody(response.body);
    return null;
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelBody(response.body);
    return null;
  }
  if (response.body === null) return null;

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    cancelBody(response.body);
    return null;
  }

  let cancelled = false;
  const cancelOnce = () => {
    if (cancelled) return;
    cancelled = true;
    cancelReader(reader);
  };

  let abortResolve: (() => void) | undefined;
  const abortPromise = new Promise<"aborted">((resolve) => {
    abortResolve = () => resolve("aborted");
  });
  const onAbort = () => {
    cancelOnce();
    abortResolve?.();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) {
        cancelOnce();
        return null;
      }
      const readPromise = reader.read();
      void readPromise.catch(() => undefined);
      const step = await Promise.race([readPromise, abortPromise]);
      if (step === "aborted") {
        cancelOnce();
        return null;
      }
      if (step.done) break;
      if (step.value === undefined) continue;
      size += step.value.byteLength;
      if (size > maxBytes) {
        cancelOnce();
        return null;
      }
      chunks.push(step.value);
    }
  } catch {
    cancelOnce();
    return null;
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    return null;
  }
}

function requestHeaders(credential: UsageCredential): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${credential.key}`,
    accept: "application/json",
  };
  const orgID = credential.metadata?.orgID;
  if (typeof orgID === "string" && !RAW_ORG_CONTROL_CHARS.test(orgID)) {
    const trimmed = orgID.trim();
    if (trimmed !== "" && !ORG_CONTROL_CHARS.test(trimmed)) {
      headers[ORG_HEADER] = trimmed;
    }
  }
  return headers;
}

export async function fetchUsage(
  credential: UsageCredential,
  options: FetchUsageOptions,
): Promise<UsageResult> {
  if (options.signal?.aborted) return unavailable;
  const url = usageUrl(credential, options.url);
  if (url === null) return unavailable;
  const controller = new AbortController();
  const external = options.signal;
  let stopped = false;
  let triggerAbort: ((reason?: unknown) => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    triggerAbort = (reason?: unknown) => {
      stopped = true;
      controller.abort(reason);
      resolve("aborted");
    };
  });
  const onAbort = (): void => triggerAbort?.(external?.reason);
  external?.addEventListener("abort", onAbort, { once: true });
  const timer: TimeoutHandle = setTimeout(() => triggerAbort?.(), normalizeTimeoutMs(options.timeoutMs));
  timer.unref?.();
  try {
    const fetchPromise = options.fetch(url, {
      method: "GET",
      headers: requestHeaders(credential),
      redirect: "manual",
      signal: controller.signal,
    });
    void fetchPromise.then(
      (late) => {
        if (stopped) cancelBody(late.body);
      },
      () => undefined,
    );
    const fetched = await Promise.race([fetchPromise, aborted]);
    if (fetched === "aborted") return unavailable;
    if (stopped) {
      cancelBody(fetched.body);
      return unavailable;
    }
    const response = fetched;
    if (response.status === 401) {
      cancelBody(response.body);
      return { type: "invalid-key" };
    }
    if (!response.ok) {
      cancelBody(response.body);
      return unavailable;
    }
    const text = await readCapped(response, MAX_USAGE_BYTES, controller.signal);
    if (text === null) return unavailable;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return unavailable;
    }
    const usage = parseUsage(parsed);
    return usage === null ? unavailable : { type: "usage", usage };
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

export function retryAfterMs(header: string | null, now: number): number | null {
  if (header === null || !Number.isFinite(now)) return null;
  const trimmed = header.trim();
  if (trimmed === "") return null;
  const ceiling = Math.min(MAX_RETRY_AFTER_MS, MAX_DATE_MS - now);
  if (ceiling <= 0) return null;
  if (DELAY_SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    if (seconds <= 0) return null;
    if (!Number.isFinite(seconds)) return ceiling;
    const ms = seconds * 1_000;
    return Number.isFinite(ms) ? Math.min(ms, ceiling) : ceiling;
  }
  if (!HTTP_DATE_PREFIX.test(trimmed)) return null;
  const date = Date.parse(trimmed);
  if (!Number.isFinite(date) || date <= now) return null;
  return Math.min(date - now, ceiling);
}
