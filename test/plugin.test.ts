import { afterEach, describe, expect, test } from "bun:test";
import { Contract } from "../src/rpc.ts";
import { readOptions } from "../src/server.ts";
import { formatSwitchNotice, GO_ACCOUNTS_TOOL_DESCRIPTION } from "../src/status.ts";

const KEY_NINE = "fake-key-cooper9-9f8e7d";
const KEY_NINETY_FIVE = "fake-key-cooper95-1a2b3c";

const usagePayload = JSON.stringify({
  usage: {
    rolling: { status: "ok", percent: 10, resetsAt: "2026-11-18T17:00:00.000Z" },
    weekly: { status: "ok", percent: 20, resetsAt: "2026-11-22T00:00:00.000Z" },
    monthly: { status: "ok", percent: 30, resetsAt: "2026-12-01T00:00:00.000Z" },
  },
});

/** Every window rate limited, so no account has headroom anywhere. */
const exhaustedPayload = JSON.stringify({
  usage: {
    rolling: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
    weekly: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
    monthly: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
  },
});

const packageVersion = async (): Promise<string> => {
  const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version: string };
  return pkg.version;
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(respond: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => respond(url, init)) as unknown as typeof fetch;
}

function expectDisposed(actual: readonly string[], expected: readonly string[]): void {
  expect([...actual].sort()).toEqual([...expected].sort());
}

interface FakeTool {
  name: string;
  description: string;
  execute: (input: { select?: string }, context: unknown) => Promise<{ content?: string }>;
}

interface FakeHook {
  name: string;
  options: unknown;
  run: (input: unknown) => Promise<void>;
}

interface FakeContextResult {
  readonly ctx: unknown;
  readonly hooks: FakeHook[];
  tool(): FakeTool;
  readonly activated: string[];
  readonly events: Array<{ name: string; data: unknown }>;
  readonly storage: Map<string, unknown>;
  readonly disposed: string[];
}

interface FakeHost {
  /** Rejects every RPC registration, as a host without the contract would. */
  readonly rpcThrows?: boolean;
  /** A registration whose dispose throws, to prove the others still run. */
  readonly throwOnDispose?: string;
  /** Rejects the tool registration, failing setup after the hooks are registered. */
  readonly toolThrows?: boolean;
  /** Custom connections supplier for testing malformed entries and reloads. */
  readonly connections?: () => readonly unknown[];
  /** Custom keys for c9 and c95. */
  readonly keys?: { readonly c9: string; readonly c95: string };
  /** Error message thrown by `integration.connection.resolve`. */
  readonly resolveThrows?: string;
  /** Error message thrown by `credential.activate`. */
  readonly activateThrows?: string;
  /** Error message thrown by `storage.set`. */
  readonly storageSetThrows?: string;
  /** Error message thrown by `rpc.events.emit`. */
  readonly rpcEmitThrows?: string;
}

function fakeContext(options: Record<string, unknown> = {}, host: FakeHost = {}): FakeContextResult {
  const hooks: FakeHook[] = [];
  const activated: string[] = [];
  const events: Array<{ name: string; data: unknown }> = [];
  const storage = new Map<string, unknown>();
  const disposed: string[] = [];
  let tool: FakeTool | undefined;

  const dispose = (name: string) => async () => {
    disposed.push(name);
    if (name === host.throwOnDispose) throw new Error("dispose exploded");
  };

  const connections = [
    { type: "credential", id: "c9", label: "cooper9", method: "key" },
    { type: "credential", id: "c95", label: "cooper95", method: "key" },
    { type: "env", name: "OPENCODE_GO_KEY" },
    { type: "credential", id: "oauth", label: "other", method: "oauth" },
  ];

  const ctx = {
    options,
    app: { name: "test", version: "0.0.0", channel: "test" },
    location: {},
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        if (host.storageSetThrows !== undefined) throw new Error(host.storageSetThrows);
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
      scan: async () => ({ entries: [] }),
    },
    integration: {
      get: async () => ({
        location: {},
        data: { id: "opencode-go", name: "OpenCode Go", methods: [], connections: host.connections?.() ?? connections },
      }),
      connection: {
        resolve: async (connection: { id?: string }) => {
          if (host.resolveThrows !== undefined) throw new Error(host.resolveThrows);
          const keyNine = host.keys?.c9 ?? KEY_NINE;
          const keyNinetyFive = host.keys?.c95 ?? KEY_NINETY_FIVE;
          return connection.id === "c9"
            ? { type: "key", key: keyNine }
            : connection.id === "c95"
              ? { type: "key", key: keyNinetyFive }
              : undefined;
        },
        active: async () => undefined,
        status: async () => undefined,
      },
      transform: async () => ({ dispose: async () => undefined }),
      reload: async () => undefined,
    },
    credential: {
      activate: async ({ credentialID }: { credentialID: string }) => {
        if (host.activateThrows !== undefined) throw new Error(host.activateThrows);
        activated.push(credentialID);
      },
    },
    session: {
      hook: async (name: string, run: (input: unknown) => Promise<void>, hookOptions: unknown) => {
        hooks.push({ name, options: hookOptions, run });
        return { dispose: dispose(name) };
      },
    },
    tool: {
      transform: async (apply: (editor: { add: (info: unknown) => void }) => void) => {
        if (host.toolThrows === true) throw new Error("tool registration refused");
        apply({
          add: (info: unknown) => {
            tool = info as FakeTool;
          },
        });
        return { dispose: dispose("tool") };
      },
    },
    rpc: {
      register: async (definition: unknown, _handlers: unknown) => {
        if (host.rpcThrows === true) throw new Error("rpc unavailable");
        if (definition !== Contract) throw new Error("unexpected contract");
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              events.push({ name, data });
              if (host.rpcEmitThrows !== undefined) throw new Error(host.rpcEmitThrows);
            },
          },
          dispose: dispose("rpc"),
        };
      },
    },
  };

  return {
    ctx,
    hooks,
    tool: () => {
      if (tool === undefined) throw new Error("tool was not registered");
      return tool;
    },
    activated,
    events,
    storage,
    disposed,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function loadServer() {
  const module = await import("../src/server.ts");
  return module.default;
}

function requestInput(request = new Request("https://opencode.ai/zen/go/v1/messages", {
  method: "POST",
  body: "{}",
  headers: { authorization: "Bearer managed" },
})) {
  return {
    sessionID: "s",
    agent: "a",
    model: { providerID: "opencode-go", modelID: "m" },
    request,
  };
}

function retryInput(status: number) {
  return {
    sessionID: "s",
    agent: "a",
    model: { providerID: "opencode-go", modelID: "m" },
    error: { type: "api", status },
    attempt: 2,
    decision: { retry: true, delay: 500 } as { retry: boolean; delay?: number },
  };
}

describe("server plugin wiring", () => {
  test("registers provider-scoped hooks, the tool, and the RPC contract", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext();
    const plugin = await loadServer();

    expect(plugin.id).toBe("opencode-go-switch");
    const cleanup = await plugin.setup(fake.ctx as never);

    expect(fake.hooks.map((hook) => hook.name)).toEqual(["http.request", "http.response", "retry"]);
    for (const hook of fake.hooks) expect(hook.options).toEqual({ providerID: "opencode-go" });

    const tool = fake.tool();
    expect(tool.name).toBe("go_accounts");
    expect(tool.description).toBe(GO_ACCOUNTS_TOOL_DESCRIPTION);
    expect(tool.description).toContain("5h");
    expect(tool.description).toContain("weekly");
    expect(tool.description).toContain("monthly");
    expect(tool.description).toContain("select");

    const text = (await tool.execute({}, {})).content ?? "";
    expect(text.split("\n")[0]).toBe(`Go Switch ${await packageVersion()}`);
    expect(text).toContain("cooper9");
    expect(text).toContain("cooper95");
    expect(text).not.toContain("fake-key");
    expect(text).not.toContain("other");
    expect(text).not.toContain("OPENCODE_GO_KEY");

    await cleanup?.();
    expectDisposed(fake.disposed, ["http.request", "http.response", "retry", "tool", "rpc"]);
  });

  test("puts a resolved key on the outgoing request", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext();
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const input = requestInput();
    await fake.hooks[0]?.run(input);

    expect(input.request.headers.get("authorization")).not.toBe("Bearer managed");
    expect(input.request.headers.get("authorization")).toMatch(/^Bearer fake-key-/);

    await cleanup?.();
  });

  test("selecting an account activates it, persists it, and emits the RPC event", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext();
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const text = (await fake.tool().execute({ select: "cooper95" }, {})).content ?? "";
    expect(text).toContain("current: cooper95 - explicitly selected");
    expect(fake.activated).toEqual(["c95"]);
    expect(fake.storage.get("opencode-go-switch.current")).toBe("c95");
    expect(fake.events).toEqual([{ name: "switched", data: { label: "cooper95", reason: "explicitly selected" } }]);

    for (const value of fake.storage.values()) expect(String(value)).not.toContain("fake-key");
    expect(JSON.stringify(fake.events)).not.toContain("fake-key");

    await cleanup?.();
  });

  test("plugin options override the endpoint", async () => {
    let requested: string | undefined;
    stubFetch((url) => {
      requested = url;
      return new Response(usagePayload, { status: 200 });
    });
    const fake = fakeContext({ usageUrl: "https://example.test/usage" });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    await fake.tool().execute({ select: "cooper9" }, {});
    expect(requested).toBe("https://example.test/usage");
    expect(fake.activated).toEqual(["c9"]);
    expect(fake.events).toEqual([{ name: "switched", data: { label: "cooper9", reason: "explicitly selected" } }]);

    await cleanup?.();
  });

  test("invalid option values fall back to the defaults", () => {
    const fallback = readOptions({
      pollIntervalMs: -1,
      usageTimeoutMs: "x",
      fallbackCooldownMs: Number.NaN,
      usageUrl: "",
      integrationID: 12,
      providerID: "   ",
    });
    expect(fallback.pollIntervalMs).toBe(300_000);
    expect(fallback.usageTimeoutMs).toBe(5_000);
    expect(fallback.fallbackCooldownMs).toBe(900_000);
    expect(fallback.usageUrl).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(fallback.integrationID).toBe("opencode-go");
    expect(fallback.providerID).toBe("opencode-go");

    const kept = readOptions({
      pollIntervalMs: 0,
      usageTimeoutMs: 1,
      fallbackCooldownMs: 1_000,
      usageUrl: "https://example.test/usage",
      integrationID: "go-two",
      providerID: "go-two",
    });
    expect(kept.pollIntervalMs).toBe(0);
    expect(kept.usageTimeoutMs).toBe(1);
    expect(kept.fallbackCooldownMs).toBe(1_000);
    expect(kept.usageUrl).toBe("https://example.test/usage");
    expect(kept.integrationID).toBe("go-two");
    expect(kept.providerID).toBe("go-two");
  });

  test("readOptions guards nullish input, rejects 0 fallbackCooldownMs, and caps timer bounds", () => {
    const missing = readOptions(undefined);
    expect(missing.pollIntervalMs).toBe(300_000);
    expect(missing.usageTimeoutMs).toBe(5_000);
    expect(missing.fallbackCooldownMs).toBe(900_000);
    expect(missing.usageUrl).toBe("https://opencode.ai/zen/go/v1/usage");

    const fromNull = readOptions(null);
    expect(fromNull.pollIntervalMs).toBe(300_000);

    const overflow = readOptions({
      pollIntervalMs: 3e9,
      usageTimeoutMs: Number.MAX_SAFE_INTEGER,
      fallbackCooldownMs: Number.POSITIVE_INFINITY,
    });
    expect(overflow.pollIntervalMs).toBe(300_000);
    expect(overflow.usageTimeoutMs).toBe(5_000);
    expect(overflow.fallbackCooldownMs).toBe(900_000);

    const zeroAndNaN = readOptions({
      pollIntervalMs: Number.NaN,
      usageTimeoutMs: Number.POSITIVE_INFINITY,
      fallbackCooldownMs: 0,
    });
    expect(zeroAndNaN.pollIntervalMs).toBe(300_000);
    expect(zeroAndNaN.usageTimeoutMs).toBe(5_000);
    expect(zeroAndNaN.fallbackCooldownMs).toBe(900_000);

    const maxValid = readOptions({
      pollIntervalMs: 2_147_483_647,
      usageTimeoutMs: 2_147_483_647,
      fallbackCooldownMs: 2_147_483_647,
    });
    expect(maxValid.pollIntervalMs).toBe(2_147_483_647);
    expect(maxValid.usageTimeoutMs).toBe(2_147_483_647);
    expect(maxValid.fallbackCooldownMs).toBe(2_147_483_647);

    const overMaxByOne = readOptions({
      pollIntervalMs: 2_147_483_648,
      usageTimeoutMs: 2_147_483_648,
      fallbackCooldownMs: 2_147_483_648,
    });
    expect(overMaxByOne.pollIntervalMs).toBe(300_000);
    expect(overMaxByOne.usageTimeoutMs).toBe(5_000);
    expect(overMaxByOne.fallbackCooldownMs).toBe(900_000);
  });

  test("non-https usageUrl fails closed and sends zero network requests", async () => {
    let calls = 0;
    stubFetch(() => {
      calls += 1;
      return new Response(usagePayload, { status: 200 });
    });
    const fake = fakeContext({ usageUrl: "http://example.test/usage" });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const text = (await fake.tool().execute({}, {})).content ?? "";
    expect(calls).toBe(0);
    expect(text).toContain("cooper9");
    expect(text).toContain("usage unknown");

    await cleanup?.();
  });

  test("loadAccounts handles status: null and missing labels, and preserves prior connections on malformed reload", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    let getCalls = 0;
    let currentConnections: readonly unknown[] = [
      { type: "credential", id: "c9", method: "key", status: null },
      { type: "credential", id: "c95", label: 42, method: "key", status: undefined },
    ];
    const fake = fakeContext(
      { pollIntervalMs: 0 },
      {
        connections: () => {
          getCalls += 1;
          return currentConnections;
        },
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const initial = (await fake.tool().execute({}, {})).content ?? "";
    expect(initial).toContain("c9 - eligible");
    expect(initial).toContain("c95 - eligible");
    expect(initial).not.toContain("disabled");

    // Next reload returns a malformed entry that throws during iteration; prior connections must stay intact.
    const callsBeforeReload = getCalls;
    currentConnections = [null];
    await fake.tool().execute({}, {});
    expect(getCalls).toBeGreaterThan(callsBeforeReload);

    const input = requestInput();
    await fake.hooks[0]?.run(input);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINE}`);

    await cleanup?.();
  });

  test("a failed RPC registration leaves the hooks and the tool working", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext({}, { rpcThrows: true });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    expect(fake.hooks.map((hook) => hook.name)).toEqual(["http.request", "http.response", "retry"]);

    const input = requestInput();
    await fake.hooks[0]?.run(input);
    expect(input.request.headers.get("authorization")).toMatch(/^Bearer fake-key-/);

    const text = (await fake.tool().execute({}, {})).content ?? "";
    expect(text.split("\n")[0]).toBe(`Go Switch ${await packageVersion()}`);
    expect(text).toContain("cooper9");
    expect(fake.events).toHaveLength(0);

    await cleanup?.();
    expectDisposed(fake.disposed, ["http.request", "http.response", "retry", "tool"]);
  });

  test("the retry hook declines a limit when every account is confirmed exhausted", async () => {
    stubFetch(() => new Response(exhaustedPayload, { status: 200 }));
    const fake = fakeContext();
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);
    await fake.tool().execute({}, {});

    const retry = fake.hooks.find((hook) => hook.name === "retry");
    const limited = retryInput(429);
    await retry?.run(limited);
    expect(limited.decision).toEqual({ retry: false });

    const serverError = retryInput(500);
    await retry?.run(serverError);
    expect(serverError.decision).toEqual({ retry: true, delay: 500 });

    await cleanup?.();
  });

  test("the retry hook leaves the decision alone while an account still has headroom", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext();
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);
    await fake.tool().execute({}, {});

    const retry = fake.hooks.find((hook) => hook.name === "retry");
    const limited = retryInput(429);
    await retry?.run(limited);
    expect(limited.decision).toEqual({ retry: true, delay: 500 });

    await cleanup?.();
  });

  test("cleanup disposes every registration and stops polling, even when one dispose throws", async () => {
    let polls = 0;
    let notifyIntervalStarted: (() => void) | undefined;
    const intervalStarted = new Promise<void>((resolve) => {
      notifyIntervalStarted = resolve;
    });
    let releaseIntervalPoll: (() => void) | undefined;
    const intervalGate = new Promise<void>((resolve) => {
      releaseIntervalPoll = resolve;
    });

    stubFetch(async () => {
      polls += 1;
      // Polls 1-2 are the startup poll; polls 3-4 are the first interval tick.
      // Holding the interval tick behind a latch prevents any 3rd poll from racing cleanup().
      if (polls >= 3) {
        if (polls === 4) notifyIntervalStarted?.();
        await intervalGate;
      }
      return new Response(usagePayload, { status: 200 });
    });
    const fake = fakeContext({ pollIntervalMs: 5 }, { throwOnDispose: "http.request" });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    await intervalStarted;
    expect(polls).toBe(4);
    expect(fake.disposed).toEqual([]);

    await cleanup?.();
    expectDisposed(fake.disposed, ["http.request", "http.response", "retry", "tool", "rpc"]);

    releaseIntervalPoll?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(polls).toBe(4);
  });

  test("sentinel keys injected into thrown dependency errors never leak into tool output, refusals, RPC, or storage", async () => {
    const sentinelNine = "sentinel-secret-key-plugin-alpha-999";
    const sentinelNinetyFive = "sentinel-secret-key-plugin-beta-888";
    const assertNoSentinels = (...values: readonly unknown[]): void => {
      for (const value of values) {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        expect(text).not.toContain(sentinelNine);
        expect(text).not.toContain(sentinelNinetyFive);
      }
    };

    stubFetch(() => {
      throw new Error(`network failure carrying ${sentinelNine} and ${sentinelNinetyFive}`);
    });
    const resolveFails = fakeContext(
      { pollIntervalMs: 0 },
      {
        keys: { c9: sentinelNine, c95: sentinelNinetyFive },
        resolveThrows: `resolve failed for ${sentinelNine}`,
      },
    );
    const plugin = await loadServer();
    const cleanupResolve = await plugin.setup(resolveFails.ctx as never);
    try {
      const status = (await resolveFails.tool().execute({}, {})).content ?? "";
      const unknownRefusal = (await resolveFails.tool().execute({ select: "missing" }, {})).content ?? "";
      expect(unknownRefusal).toContain('Refused: no connected account is labelled "missing"');
      assertNoSentinels(status, unknownRefusal, resolveFails.events, [...resolveFails.storage.values()]);
    } finally {
      await cleanupResolve?.();
    }

    const switchDepsFail = fakeContext(
      { pollIntervalMs: 0 },
      {
        keys: { c9: sentinelNine, c95: sentinelNinetyFive },
        activateThrows: `activate failed for ${sentinelNinetyFive}`,
        storageSetThrows: `storage.set failed for ${sentinelNinetyFive}`,
        rpcEmitThrows: `rpc.emit failed for ${sentinelNinetyFive}`,
      },
    );
    const cleanupSwitch = await plugin.setup(switchDepsFail.ctx as never);
    try {
      const req = requestInput();
      await switchDepsFail.hooks.find((h) => h.name === "http.request")?.run(req);
      await switchDepsFail.hooks.find((h) => h.name === "http.response")?.run({
        ...req,
        response: new Response("rate limited", { status: 429 }),
      });
      await switchDepsFail.hooks.find((h) => h.name === "retry")?.run(retryInput(429));

      const status = (await switchDepsFail.tool().execute({}, {})).content ?? "";
      const coolingRefusal = (await switchDepsFail.tool().execute({ select: "cooper9" }, {})).content ?? "";
      expect(coolingRefusal).toContain('Refused: "cooper9" is cooling down');
      assertNoSentinels(
        status,
        coolingRefusal,
        switchDepsFail.events,
        [...switchDepsFail.storage.values()],
        switchDepsFail.activated,
      );
    } finally {
      await cleanupSwitch?.();
    }
  });

  test("a setup that fails part way disposes the hooks it already registered", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext({}, { toolThrows: true });
    const plugin = await loadServer();

    await expect(plugin.setup(fake.ctx as never)).rejects.toThrow("tool registration refused");
    expectDisposed(fake.disposed, ["http.request", "http.response", "retry"]);
  });

  test("calling cleanup twice runs each disposer once and aborts in-flight usage reads", async () => {
    const signals: AbortSignal[] = [];
    stubFetch((_url, init) => {
      if (init?.signal !== undefined && init.signal !== null) signals.push(init.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
          once: true,
        });
      });
    });
    const fake = fakeContext({ pollIntervalMs: 0 });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    await waitFor(() => signals.length >= 2, 1_000);
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);

    await Promise.all([cleanup?.(), cleanup?.()]);
    await cleanup?.();

    expect(fake.disposed).toHaveLength(5);
    expectDisposed(fake.disposed, ["http.request", "http.response", "retry", "tool", "rpc"]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    // After cleanup, emitSwitch and connections are cleared so no switch events or key writes occur.
    const input = requestInput();
    await fake.hooks[0]?.run(input);
    expect(input.request.headers.get("authorization")).toBe("Bearer managed");
    expect(fake.events).toEqual([]);
  });
});

describe("TUI plugin", () => {
  test("shows a Go Switch toast for a switched event and unsubscribes on cleanup", async () => {
    const toasts: Array<{ title?: string; message: string; variant?: string }> = [];
    let subscribed: string | undefined;
    let unsubscribed = false;

    const context = {
      options: {},
      client: {
        rpc: (definition: unknown) => {
          if (definition !== Contract) throw new Error("unexpected contract");
          return {
            events: {
              on: (name: string, handler: (event: { data: { label: string; reason: string } }) => void) => {
                subscribed = name;
                handler({ data: { label: "cooper95", reason: "cooper9 monthly limit" } });
                return () => {
                  unsubscribed = true;
                };
              },
            },
          };
        },
      },
      ui: { toast: { show: (options: { title?: string; message: string; variant?: string }) => toasts.push(options) } },
    };

    const plugin = (await import("../src/tui.ts")).default;
    const cleanup = await plugin.setup(context as never);

    expect(subscribed).toBe("switched");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toEqual({
      title: "Go Switch",
      message: formatSwitchNotice("cooper95", "cooper9 monthly limit"),
      variant: "info",
    });
    expect(JSON.stringify(toasts)).not.toContain("fake-key");

    expect(typeof cleanup).toBe("function");
    await cleanup?.();
    expect(unsubscribed).toBe(true);
  });

  test("degrades to a no-op when rpc registration throws", async () => {
    const context = {
      options: {},
      client: {
        rpc: () => {
          throw new Error("rpc unavailable");
        },
      },
      ui: { toast: { show: () => undefined } },
    };

    const plugin = (await import("../src/tui.ts")).default;
    const cleanup = await plugin.setup(context as never);
    expect(cleanup).toBeUndefined();
  });

  test("survives a throwing toast.show without breaking the listener", async () => {
    let emitted: ((event: { data: { label: string; reason: string } }) => void) | undefined;
    let calls = 0;
    let unsubscribed = false;

    const context = {
      options: {},
      client: {
        rpc: () => ({
          events: {
            on: (_name: string, handler: (event: { data: { label: string; reason: string } }) => void) => {
              emitted = handler;
              return () => {
                unsubscribed = true;
              };
            },
          },
        }),
      },
      ui: {
        toast: {
          show: () => {
            calls += 1;
            throw new Error("toast exploded");
          },
        },
      },
    };

    const plugin = (await import("../src/tui.ts")).default;
    const cleanup = await plugin.setup(context as never);

    expect(() => emitted?.({ data: { label: "cooper95", reason: "cooper9 monthly limit" } })).not.toThrow();
    expect(calls).toBe(1);
    await cleanup?.();
    expect(unsubscribed).toBe(true);
  });
});
