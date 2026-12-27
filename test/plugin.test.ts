import { afterEach, describe, expect, test } from "bun:test";
import { Contract } from "../src/rpc.js";
import { readOptions } from "../src/server.js";
import { GO_ACCOUNTS_TOOL_DESCRIPTION } from "../src/status.js";
import { expectNoSecrets } from "./support.js";

const KEY_NINE = "fake-key-cooper9-9f8e7d";
const KEY_NINETY_FIVE = "fake-key-cooper95-1a2b3c";

const usagePayload = JSON.stringify({
  usage: {
    rolling: { status: "ok", percent: 10, resetsAt: "2026-11-18T17:00:00.000Z" },
    weekly: { status: "ok", percent: 20, resetsAt: "2026-11-22T00:00:00.000Z" },
    monthly: { status: "ok", percent: 30, resetsAt: "2026-12-01T00:00:00.000Z" },
  },
});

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

function stubFetch(respond: (input: string | Request, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: string | Request, init?: RequestInit) =>
    respond(input, init)) as unknown as typeof fetch;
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

interface FakeConnection {
  readonly type: string;
  readonly id?: string;
  readonly label?: string;
  readonly method?: string;
  readonly name?: string;
  readonly status?: unknown;
}

interface FakeContextResult {
  readonly ctx: unknown;
  readonly hooks: FakeHook[];
  tool(): FakeTool;
  readonly activated: string[];
  readonly events: Array<{ name: string; data: unknown }>;
  readonly storage: Map<string, unknown>;
  readonly disposed: string[];
  readonly integrationGets: Array<{ integrationID: string }>;
}

interface FakeHost {
  readonly rpcThrows?: boolean;
  readonly throwOnDispose?: string;
  readonly toolThrows?: boolean;
  readonly connections?: readonly FakeConnection[] | (() => readonly unknown[] | Promise<readonly unknown[]>);
  readonly keys?: { readonly c9: string; readonly c95: string };
  readonly resolve?: (connection: FakeConnection) => Promise<unknown>;
  readonly initialStorage?: Readonly<Record<string, unknown>>;
  readonly resolveThrows?: string;
  readonly activateThrows?: string;
  readonly storageSetThrows?: string;
  readonly rpcEmitThrows?: string;
}

function fakeContext(options: Record<string, unknown> = {}, host: FakeHost = {}): FakeContextResult {
  const hooks: FakeHook[] = [];
  const activated: string[] = [];
  const events: Array<{ name: string; data: unknown }> = [];
  const storage = new Map<string, unknown>(Object.entries(host.initialStorage ?? {}));
  const disposed: string[] = [];
  const integrationGets: Array<{ integrationID: string }> = [];
  let tool: FakeTool | undefined;

  const dispose = (name: string) => async () => {
    disposed.push(name);
    if (name === host.throwOnDispose) throw new Error("dispose exploded");
  };

  const defaultConnections: readonly FakeConnection[] = [
    { type: "credential", id: "c9", label: "cooper9", method: "key" },
    { type: "credential", id: "c95", label: "cooper95", method: "key" },
    { type: "env", name: "OPENCODE_GO_KEY" },
    { type: "credential", id: "oauth", label: "other", method: "oauth" },
  ];

  const defaultResolve = async (connection: FakeConnection) => {
    if (host.resolveThrows !== undefined) throw new Error(host.resolveThrows);
    const keyNine = host.keys?.c9 ?? KEY_NINE;
    const keyNinetyFive = host.keys?.c95 ?? KEY_NINETY_FIVE;
    return connection.id === "c9"
      ? { type: "key", key: keyNine }
      : connection.id === "c95"
        ? { type: "key", key: keyNinetyFive }
        : undefined;
  };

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
      get: async (input: { integrationID: string }) => {
        integrationGets.push(input);
        const connections =
          typeof host.connections === "function" ? await host.connections() : (host.connections ?? defaultConnections);
        return { location: {}, data: { id: input.integrationID, name: "OpenCode Go", methods: [], connections } };
      },
      connection: {
        resolve: host.resolve ?? defaultResolve,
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
    integrationGets,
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
  const module = await import("../src/server.js");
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
    stubFetch((input) => {
      requested = typeof input === "string" ? input : input.url;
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

  test.each([
    {
      name: "undefined input",
      input: undefined,
      expected: {
        pollIntervalMs: 300_000,
        usageTimeoutMs: 5_000,
        fallbackCooldownMs: 900_000,
        usageUrl: "https://opencode.ai/zen/go/v1/usage",
        integrationID: "opencode-go",
        providerID: "opencode-go",
      },
    },
    {
      name: "null input",
      input: null,
      expected: { pollIntervalMs: 300_000 },
    },
    {
      name: "invalid values",
      input: {
        pollIntervalMs: -1,
        usageTimeoutMs: "x",
        fallbackCooldownMs: Number.NaN,
        usageUrl: "",
        integrationID: 12,
        providerID: "   ",
      },
      expected: {
        pollIntervalMs: 300_000,
        usageTimeoutMs: 5_000,
        fallbackCooldownMs: 900_000,
        usageUrl: "https://opencode.ai/zen/go/v1/usage",
        integrationID: "opencode-go",
        providerID: "opencode-go",
      },
    },
    {
      name: "zero and non-finite timers",
      input: {
        pollIntervalMs: Number.NaN,
        usageTimeoutMs: Number.POSITIVE_INFINITY,
        fallbackCooldownMs: 0,
      },
      expected: {
        pollIntervalMs: 300_000,
        usageTimeoutMs: 5_000,
        fallbackCooldownMs: 900_000,
      },
    },
    {
      name: "overflowing timer bounds",
      input: {
        pollIntervalMs: 3e9,
        usageTimeoutMs: Number.MAX_SAFE_INTEGER,
        fallbackCooldownMs: Number.POSITIVE_INFINITY,
      },
      expected: {
        pollIntervalMs: 300_000,
        usageTimeoutMs: 5_000,
        fallbackCooldownMs: 900_000,
      },
    },
    {
      name: "one past 32-bit timer max",
      input: {
        pollIntervalMs: 2_147_483_648,
        usageTimeoutMs: 2_147_483_648,
        fallbackCooldownMs: 2_147_483_648,
      },
      expected: {
        pollIntervalMs: 300_000,
        usageTimeoutMs: 5_000,
        fallbackCooldownMs: 900_000,
      },
    },
    {
      name: "32-bit timer max",
      input: {
        pollIntervalMs: 2_147_483_647,
        usageTimeoutMs: 2_147_483_647,
        fallbackCooldownMs: 2_147_483_647,
      },
      expected: {
        pollIntervalMs: 2_147_483_647,
        usageTimeoutMs: 2_147_483_647,
        fallbackCooldownMs: 2_147_483_647,
      },
    },
    {
      name: "valid custom values",
      input: {
        pollIntervalMs: 0,
        usageTimeoutMs: 1,
        fallbackCooldownMs: 1_000,
        usageUrl: "https://example.test/usage",
        integrationID: "go-two",
        providerID: "go-two",
      },
      expected: {
        pollIntervalMs: 0,
        usageTimeoutMs: 1,
        fallbackCooldownMs: 1_000,
        usageUrl: "https://example.test/usage",
        integrationID: "go-two",
        providerID: "go-two",
      },
    },
  ])("readOptions normalizes $name", ({ input, expected }) => {
    expect(readOptions(input)).toMatchObject(expected);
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

    const callsBeforeReload = getCalls;
    currentConnections = [null];
    await fake.tool().execute({}, {});
    expect(getCalls).toBeGreaterThan(callsBeforeReload);

    const input = requestInput();
    await fake.hooks[0]?.run(input);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINE}`);

    await cleanup?.();
  });

  test("an account list that arrives after a newer one does not take the new account's connection away", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const nine = { type: "credential", id: "c9", label: "cooper9", method: "key" };
    const ninetyFive = { type: "credential", id: "c95", label: "cooper95", method: "key" };
    const gate = Promise.withResolvers<void>();
    let connected: readonly FakeConnection[] = [nine];
    let delayNext = false;
    let delayed = false;
    const fake = fakeContext(
      { pollIntervalMs: 0 },
      {
        connections: async () => {
          const snapshot = connected;
          if (delayNext) {
            delayNext = false;
            delayed = true;
            await gate.promise;
          }
          return snapshot;
        },
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);
    await fake.tool().execute({}, {});

    delayNext = true;
    const older = fake.tool().execute({}, {});
    await waitFor(() => delayed, 1_000);
    connected = [nine, ninetyFive];
    expect((await fake.tool().execute({ select: "cooper95" }, {})).content).toContain("current: cooper95");
    gate.resolve();

    expect((await older).content).toContain("cooper95 (current) - eligible");
    const input = requestInput();
    await fake.hooks[0]?.run(input);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINETY_FIVE}`);
    expect(fake.storage.get("opencode-go-switch.current")).toBe("c95");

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

  test("cleanup disposes every registration and stops polling, even when one dispose throws", async () => {
    const STARTUP_POLLS = 2;
    let polls = 0;
    const intervalStarted = Promise.withResolvers<void>();
    const intervalGate = Promise.withResolvers<void>();

    stubFetch(async () => {
      polls += 1;
      const isIntervalTick = polls > STARTUP_POLLS;
      if (isIntervalTick) {
        if (polls === STARTUP_POLLS * 2) intervalStarted.resolve();
        await intervalGate.promise;
      }
      return new Response(usagePayload, { status: 200 });
    });
    const fake = fakeContext({ pollIntervalMs: 5 }, { throwOnDispose: "http.request" });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    await intervalStarted.promise;
    expect(polls).toBe(4);
    expect(fake.disposed).toEqual([]);

    await cleanup?.();
    expectDisposed(fake.disposed, ["http.request", "http.response", "retry", "tool", "rpc"]);

    intervalGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(polls).toBe(4);
  });

  test("cleanup while integration.get is pending discards the late result without resolving keys or exposing accounts", async () => {
    const gate = Promise.withResolvers<void>();
    let started = false;
    let resolveCalls = 0;
    const connections = [
      { type: "credential", id: "c9", label: "cooper9", method: "key" },
      { type: "credential", id: "c95", label: "cooper95", method: "key" },
    ];
    const fake = fakeContext(
      { pollIntervalMs: 0 },
      {
        connections: async () => {
          started = true;
          await gate.promise;
          return connections;
        },
        resolve: async (connection) => {
          resolveCalls += 1;
          return { type: "key", key: connection.id === "c9" ? KEY_NINE : KEY_NINETY_FIVE };
        },
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);
    await waitFor(() => started, 1_000);
    expect(fake.integrationGets).toHaveLength(1);

    await cleanup?.();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fake.integrationGets).toHaveLength(1);
    expect(resolveCalls).toBe(0);
    expect(fake.activated).toEqual([]);
    expect(fake.events).toEqual([]);
    expect(fake.storage.size).toBe(0);

    const toolText = (await fake.tool().execute({}, {})).content ?? "";
    expect(toolText).toContain("No OpenCode Go keys are connected");
    expect(toolText).not.toContain("cooper9");
    expect(toolText).not.toContain("cooper95");

    const request = requestInput();
    await fake.hooks.find((hook) => hook.name === "http.request")?.run(request);
    expect(request.request.headers.get("authorization")).toBe("Bearer managed");
    expect(resolveCalls).toBe(0);
    expect(fake.activated).toEqual([]);
  });

  test("sentinel keys injected into thrown dependency errors never leak into tool output, refusals, RPC, or storage", async () => {
    const sentinelNine = "sentinel-secret-key-plugin-alpha-999";
    const sentinelNinetyFive = "sentinel-secret-key-plugin-beta-888";
    const sentinels = [sentinelNine, sentinelNinetyFive];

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
      expectNoSecrets(sentinels, status, unknownRefusal, resolveFails.events, [...resolveFails.storage.values()]);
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
      expectNoSecrets(
        sentinels,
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

    const input = requestInput();
    await fake.hooks[0]?.run(input);
    expect(input.request.headers.get("authorization")).toBe("Bearer managed");
    expect(fake.events).toEqual([]);
  });

  test("the http.response hook retries a 429 on the next account via global fetch and emits the switch", async () => {
    const limited = new Set<string>();
    const retried: Array<{ url: string; auth: string | null; body: string }> = [];
    stubFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const auth = request.headers.get("authorization");
      const key = auth?.replace("Bearer ", "") ?? "";
      if (request.url.endsWith("/usage")) {
        const resetsAt = key === KEY_NINE ? "2098-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z";
        const open = { status: "ok", percent: 10, resetsAt: "2099-01-01T00:00:00.000Z" };
        const monthly = limited.has(key)
          ? { status: "rate-limited", percent: 100, resetsAt }
          : { status: "ok", percent: 10, resetsAt };
        return Response.json({ usage: { rolling: open, weekly: open, monthly } });
      }
      retried.push({ url: request.url, auth, body: await request.text() });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const fake = fakeContext();
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const reqHook = fake.hooks.find((hook) => hook.name === "http.request")!;
    const resHook = fake.hooks.find((hook) => hook.name === "http.response")!;

    const input = requestInput(
      new Request("https://opencode.ai/zen/go/v1/messages", {
        method: "POST",
        body: JSON.stringify({ prompt: "hello" }),
        headers: { authorization: "Bearer managed" },
      }),
    );
    await reqHook.run(input);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINE}`);
    expect(input.request.headers.get("authorization")).not.toBe(`Bearer ${KEY_NINETY_FIVE}`);

    limited.add(KEY_NINE);
    const responseInput = {
      ...input,
      response: new Response("rate limited", { status: 429 }),
    };
    await resHook.run(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(await responseInput.response.json()).toEqual({ ok: true });
    expect(retried).toEqual([
      {
        url: "https://opencode.ai/zen/go/v1/messages",
        auth: `Bearer ${KEY_NINETY_FIVE}`,
        body: JSON.stringify({ prompt: "hello" }),
      },
    ]);
    expect(fake.activated.at(-1)).toBe("c95");
    expect(fake.storage.get("opencode-go-switch.current")).toBe("c95");
    expect(fake.events.at(-1)).toEqual({
      name: "switched",
      data: { label: "cooper95", reason: "cooper9 monthly limit" },
    });

    await cleanup?.();
  });

  test("a connection with a status is marked disabled and skipped in favor of a healthy account", async () => {
    stubFetch((input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const resetsAt = key === KEY_NINE ? "2098-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z";
      const window = { status: "ok", percent: 10, resetsAt };
      return Response.json({ usage: { rolling: window, weekly: window, monthly: window } });
    });

    const fake = fakeContext(
      {},
      {
        connections: [
          { type: "credential", id: "c9", label: "cooper9", method: "key", status: { type: "error", message: "revoked" } },
          { type: "credential", id: "c95", label: "cooper95", method: "key" },
        ],
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const input = requestInput();
    await fake.hooks.find((hook) => hook.name === "http.request")!.run(input);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINETY_FIVE}`);
    expect(input.request.headers.get("authorization")).not.toBe(`Bearer ${KEY_NINE}`);

    const status = (await fake.tool().execute({ select: "cooper9" }, {})).content ?? "";
    expect(status).toContain("cooper9");
    expect(status).toContain("disabled");
    expect(fake.activated).toEqual(["c95"]);

    await cleanup?.();
  });

  test("a blank connection label falls back to the connection id", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext(
      {},
      {
        connections: [
          { type: "credential", id: "c9", label: "   ", method: "key" },
          { type: "credential", id: "c95", label: "cooper95", method: "key" },
        ],
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const text = (await fake.tool().execute({ select: "c9" }, {})).content ?? "";
    expect(text).toContain("current: c9 - explicitly selected");
    expect(text).toContain("cooper95");
    expect(text).not.toContain("fake-key");
    expect(fake.activated).toEqual(["c9"]);

    await cleanup?.();
  });

  test("a non-key resolved connection is ignored and the healthy key account is chosen instead", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext(
      {},
      {
        resolve: async (connection) =>
          connection.id === "c9"
            ? { type: "oauth", access: "fake-oauth-token" }
            : connection.id === "c95"
              ? { type: "key", key: KEY_NINETY_FIVE }
              : undefined,
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    const input = requestInput();
    await fake.hooks.find((hook) => hook.name === "http.request")!.run(input);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINETY_FIVE}`);
    expect(input.request.headers.get("authorization")).not.toContain("fake-oauth-token");
    expect(fake.activated).toEqual(["c95"]);

    const status = (await fake.tool().execute({ select: "cooper9" }, {})).content ?? "";
    expect(status).toContain("cooper9");
    expect(status).toContain("invalid key");
    expect(fake.activated).toEqual(["c95"]);

    await cleanup?.();
  });

  test("credential metadata server and orgID are passed through to usage requests", async () => {
    const calls: Array<{ url: string; auth: string | null; org: string | null }> = [];
    stubFetch((input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        auth: request.headers.get("authorization"),
        org: request.headers.get("x-opencode-org-id"),
      });
      return new Response(usagePayload, { status: 200 });
    });

    const fake = fakeContext(
      {},
      {
        resolve: async (connection) =>
          connection.id === "c9"
            ? { type: "key", key: KEY_NINE, metadata: { server: "https://custom.example.test/ignored", orgID: "org_42" } }
            : connection.id === "c95"
              ? { type: "key", key: KEY_NINETY_FIVE }
              : undefined,
      },
    );
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    await fake.tool().execute({}, {});

    expect(calls).toContainEqual({
      url: "https://custom.example.test/zen/go/v1/usage",
      auth: `Bearer ${KEY_NINE}`,
      org: "org_42",
    });
    expect(calls).toContainEqual({
      url: "https://opencode.ai/zen/go/v1/usage",
      auth: `Bearer ${KEY_NINETY_FIVE}`,
      org: null,
    });

    await cleanup?.();
  });

  test("custom integrationID and providerID options are forwarded to integration and hooks", async () => {
    stubFetch(() => new Response(usagePayload, { status: 200 }));
    const fake = fakeContext({ integrationID: "custom-integration", providerID: "custom-provider" });
    const plugin = await loadServer();
    const cleanup = await plugin.setup(fake.ctx as never);

    for (const hook of fake.hooks) expect(hook.options).toEqual({ providerID: "custom-provider" });

    const input = {
      ...requestInput(),
      model: { providerID: "custom-provider", modelID: "m" },
    };
    await fake.hooks.find((hook) => hook.name === "http.request")!.run(input);
    expect(fake.integrationGets.every((call) => call.integrationID === "custom-integration")).toBe(true);
    expect(fake.integrationGets.length).toBeGreaterThan(0);
    expect(input.request.headers.get("authorization")).toMatch(/^Bearer fake-key-/);

    await cleanup?.();
  });

  test.each([123, null, "", { id: "c95" }])(
    "non-string or empty stored current value (%p) is ignored in favor of normal selection",
    async (stored) => {
      stubFetch((input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
        const resetsAt = key === KEY_NINE ? "2098-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z";
        const window = { status: "ok", percent: 10, resetsAt };
        return Response.json({ usage: { rolling: window, weekly: window, monthly: window } });
      });

      const fake = fakeContext({}, { initialStorage: { "opencode-go-switch.current": stored } });
      const plugin = await loadServer();
      const cleanup = await plugin.setup(fake.ctx as never);

      const input = requestInput();
      await fake.hooks.find((hook) => hook.name === "http.request")!.run(input);
      expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_NINE}`);
      expect(input.request.headers.get("authorization")).not.toBe(`Bearer ${KEY_NINETY_FIVE}`);
      expect(fake.storage.get("opencode-go-switch.current")).toBe("c9");

      await cleanup?.();
    },
  );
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

    const plugin = (await import("../src/tui.js")).default;
    const cleanup = await plugin.setup(context as never);

    expect(subscribed).toBe("switched");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toEqual({
      title: "Go Switch",
      message: "Now using cooper95 (cooper9 monthly limit)",
      variant: "info",
    });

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

    const plugin = (await import("../src/tui.js")).default;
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

    const plugin = (await import("../src/tui.js")).default;
    const cleanup = await plugin.setup(context as never);

    expect(() => emitted?.({ data: { label: "cooper95", reason: "cooper9 monthly limit" } })).not.toThrow();
    expect(calls).toBe(1);
    await cleanup?.();
    expect(unsubscribed).toBe(true);
  });
});
