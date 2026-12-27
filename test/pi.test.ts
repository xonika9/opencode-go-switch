import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Api, ApiKeyCredential, AuthPrompt, Model, Provider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { createSwitchingFetch } from "../src/fetch.js";
import { createPiAccounts } from "../src/pi-accounts.js";
import goSwitch from "../src/pi.js";
import { GO_ACCOUNTS_TOOL_DESCRIPTION } from "../src/status.js";
import { createHarness, expectNoSecrets } from "./support.js";

const GO = "opencode-go";
const SECOND = "opencode-go-2";
const KEY_ONE = "fake-key-one-9f8e7d";
const KEY_TWO = "fake-key-two-1a2b3c";
const EARLIER_RESET = "2098-01-01T00:00:00.000Z";
const LATER_RESET = "2099-01-01T00:00:00.000Z";
const LIMIT = JSON.stringify({
  type: "error",
  error: { type: "GoUsageLimitError", message: "Monthly usage limit reached" },
});

const PROTOCOLS = [
  ["openai-completions", "authorization"],
  ["openai-responses", "authorization"],
  ["anthropic-messages", "x-api-key"],
  ["google-generative-ai", "x-goog-api-key"],
] as const;

type Handler = (event: unknown, ctx: unknown) => unknown;

const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalApiKey = process.env.OPENCODE_API_KEY;
let agentDir = "";
const running: Array<() => Promise<void>> = [];

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "go-switch-pi-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.OPENCODE_API_KEY;
});

afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalApiKey === undefined) delete process.env.OPENCODE_API_KEY;
  else process.env.OPENCODE_API_KEY = originalApiKey;
  await rm(agentDir, { recursive: true, force: true });
});

function trackIntervals() {
  const created: unknown[] = [];
  const cleared: unknown[] = [];
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = originalSetInterval(...args);
    created.push(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
    cleared.push(handle);
    return originalClearInterval(handle);
  }) as typeof clearInterval;
  return { created, cleared };
}

interface Sent {
  readonly path: string;
  readonly headers: Headers;
  readonly body: string;
}

function fakeGo(limited: Set<string>, invalid: Set<string> = new Set()): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "opencode.ai") throw new Error(`unexpected host ${url.hostname}`);
    const key =
      request.headers.get("x-goog-api-key") ??
      request.headers.get("x-api-key") ??
      (request.headers.get("authorization") ?? "").replace("Bearer ", "");
    if (url.pathname.endsWith("/usage")) {
      if (invalid.has(key)) return new Response("unauthorized", { status: 401 });
      const open = { status: "ok", percent: 10, resetsAt: LATER_RESET };
      const resetsAt = key === KEY_ONE ? EARLIER_RESET : LATER_RESET;
      const monthly = limited.has(key)
        ? { status: "rate-limited", percent: 100, resetsAt }
        : { status: "ok", percent: 10, resetsAt };
      return Response.json({ usage: { rolling: open, weekly: open, monthly } });
    }
    sent.push({ path: url.pathname, headers: request.headers, body: await request.text() });
    if (invalid.has(key)) return new Response("unauthorized", { status: 401 });
    return limited.has(key)
      ? new Response(LIMIT, { status: 429, headers: { "content-type": "application/json" } })
      : new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return sent;
}

function credential(key: string, label?: string): ApiKeyCredential {
  return label === undefined
    ? { type: "api_key", key }
    : { type: "api_key", key, env: { OPENCODE_GO_LABEL: label } };
}

const BOTH = { [GO]: credential(KEY_ONE, "one"), [SECOND]: credential(KEY_TWO, "two") };

async function createRuntime(credentials: Readonly<Record<string, ApiKeyCredential>>) {
  const store = new InMemoryCredentialStore();
  for (const [id, value] of Object.entries(credentials)) await store.modify(id, async () => value);
  const runtime = await ModelRuntime.create({ credentials: store, modelsPath: null, allowModelNetwork: false });
  return { store, runtime, registry: new ModelRegistry(runtime) };
}

function loadExtension(registry: ModelRegistry) {
  const handlers = new Map<string, Handler>();
  const notifications: string[] = [];
  const notices: Array<{ readonly message: string; readonly level: string | undefined }> = [];
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  let completions:
    | ((prefix: string) => Array<{ value: string; label: string; description?: string }> | null)
    | undefined;
  let tool: ((id: string, params: { select?: string }) => Promise<{ content: Array<{ text: string }> }>) | undefined;
  let toolDefinition:
    | { readonly name: string; readonly description: string; readonly annotations?: ToolAnnotations }
    | undefined;
  const ctx = {
    modelRegistry: registry,
    ui: {
      notify: (message: string, level?: string) => {
        notifications.push(message);
        notices.push({ message, level });
      },
    },
  };
  goSwitch({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (
      _name: string,
      options: {
        handler: typeof command;
        getArgumentCompletions?: typeof completions;
      },
    ) => {
      command = options.handler;
      completions = options.getArgumentCompletions;
    },
    registerTool: (definition: {
      name: string;
      description: string;
      annotations?: ToolAnnotations;
      execute: typeof tool;
    }) => {
      tool = definition.execute;
      toolDefinition = {
        name: definition.name,
        description: definition.description,
        annotations: definition.annotations,
      };
    },
  } as unknown as ExtensionAPI);
  const stop = async (): Promise<void> => {
    await handlers.get("session_shutdown")?.({}, ctx);
  };
  running.push(stop);
  return {
    notifications,
    notices,
    toolDefinition,
    stop,
    start: async (ui = ctx.ui) => {
      await handlers.get("session_start")?.({}, { modelRegistry: registry, ui });
    },
    complete: (prefix: string) => completions?.(prefix) ?? null,
    command: async (args = "") => {
      await command?.(args, ctx);
      return notifications.at(-1) ?? "";
    },
    tool: async (params: { select?: string } = {}) => (await tool?.("call", params))?.content[0]?.text ?? "",
  };
}

async function startedWith(credentials: Readonly<Record<string, ApiKeyCredential>>) {
  const runtime = await createRuntime(credentials);
  const extension = loadExtension(runtime.registry);
  await extension.start();
  return { ...runtime, ...extension };
}

function modelOf(registry: ModelRegistry, api: string = "openai-completions"): Model<Api> {
  const model = registry.getAll().find((candidate) => candidate.provider === GO && candidate.api === api);
  if (model === undefined) throw new Error(`no ${api} model in Pi's catalog`);
  return model;
}

async function ask(registry: ModelRegistry, model = modelOf(registry)) {
  return await registry
    .streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] })
    .result();
}

describe("requests", () => {
  test.each(PROTOCOLS)("%s: a limit re-sends the same request with the next account's key", async (api, header) => {
    const limited = new Set<string>();
    const sent = fakeGo(limited);
    const { registry, notifications, command } = await startedWith(BOTH);
    await command();

    await ask(registry, modelOf(registry, api));
    limited.add(KEY_ONE);
    await ask(registry, modelOf(registry, api));

    const value = (key: string): string => (header === "authorization" ? `Bearer ${key}` : key);
    expect(sent.map((request) => request.headers.get(header))).toEqual([KEY_ONE, KEY_ONE, KEY_TWO].map(value));
    expect(sent[2]!.path).toBe(sent[1]!.path);
    expect(sent[2]!.body).toBe(sent[1]!.body);
    expect(JSON.stringify([...sent[2]!.headers])).not.toContain(KEY_ONE);
    expect(notifications.at(-1)).toBe("Now using two (one monthly limit)");
  });

  test("when every account is limited, Pi gets the provider's own error after one try each", async () => {
    const limited = new Set<string>();
    const sent = fakeGo(limited);
    const { registry, command } = await startedWith(BOTH);
    await command();
    limited.add(KEY_ONE).add(KEY_TWO);

    const message = await ask(registry);

    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("Monthly usage limit reached");
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO}`,
    ]);
  });

  test("a caller's own fetch carries the retry too", async () => {
    const limited = new Set([KEY_ONE]);
    const sent = fakeGo(new Set());
    const { registry, command } = await startedWith(BOTH);
    await command();
    const carried: Array<string | null> = [];

    await registry
      .streamSimple(
        modelOf(registry),
        { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
        {
          fetch: (async (input: Request) => {
            const key = input.headers.get("authorization")?.replace("Bearer ", "") ?? null;
            carried.push(key);
            if (key === null || !limited.has(key)) return new Response("data: [DONE]\n\n");
            return new Response(LIMIT, { status: 401 });
          }) as typeof fetch,
        },
      )
      .result();

    expect(carried).toEqual([KEY_ONE, KEY_TWO]);
    expect(sent).toEqual([]);
  });

  test("the account in use is remembered by the next session", async () => {
    const sent = fakeGo(new Set());
    const first = await startedWith(BOTH);
    await first.command("two");
    await first.stop();

    const second = await startedWith(BOTH);
    await ask(second.registry);

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_TWO}`]);
  });

  test("a damaged state file does not stop requests and is replaced by the next choice", async () => {
    await writeFile(join(agentDir, "opencode-go-switch.json"), "{");
    const sent = fakeGo(new Set());
    const { registry } = await startedWith(BOTH);

    await ask(registry);

    expect(sent).toHaveLength(1);
    expect(JSON.parse(await readFile(join(agentDir, "opencode-go-switch.json"), "utf8"))).toEqual({ current: GO });
  });

  test("persisting the current account creates a nested agent dir with 0600 file mode", async () => {
    const nested = join(agentDir, "nested", "fresh-pi-agent");
    process.env.PI_CODING_AGENT_DIR = nested;
    fakeGo(new Set());
    const { command } = await startedWith(BOTH);

    await command("two");

    const file = join(nested, "opencode-go-switch.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ current: SECOND });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(nested)).mode & 0o077).toBe(0);
  });

  test("persisting the current account leaves no .tmp file behind when rename fails", async () => {
    await mkdir(join(agentDir, "opencode-go-switch.json"));
    const sent = fakeGo(new Set());
    const { registry, command } = await startedWith(BOTH);

    expect(await command("two")).toContain("current: two");
    await ask(registry);

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_TWO}`]);
    expect(await readdir(agentDir)).toEqual(["opencode-go-switch.json"]);
  });

  test("a save overtaken by a newer one does not replace the newer choice", async () => {
    fakeGo(new Set());
    const slow = await startedWith(BOTH);
    const fast = await startedWith(BOTH);
    const real = { ...fsPromises };
    const gate = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    let first = true;
    await mock.module("node:fs/promises", () => ({
      ...real,
      writeFile: async (...args: Parameters<typeof writeFile>) => {
        await real.writeFile(...args);
        if (!first) return;
        first = false;
        written.resolve();
        await gate.promise;
      },
    }));
    try {
      const overtaken = slow.command("one");
      await written.promise;
      await fast.command("two");
      gate.resolve();
      await overtaken;
    } finally {
      await mock.module("node:fs/promises", () => real);
    }

    expect(await readdir(agentDir)).toEqual(["opencode-go-switch.json"]);
    expect(JSON.parse(await readFile(join(agentDir, "opencode-go-switch.json"), "utf8"))).toEqual({ current: SECOND });
  });

  test("overlapping in-process saves cannot reorder renames so an older choice wins", async () => {
    fakeGo(new Set());
    const slow = await startedWith(BOTH);
    const fast = await startedWith(BOTH);
    const real = { ...fsPromises };
    const firstRenameStarted = Promise.withResolvers<void>();
    const releaseFirstRename = Promise.withResolvers<void>();
    const secondWriteDone = Promise.withResolvers<void>();
    const secondRenameDone = Promise.withResolvers<void>();
    let writes = 0;
    let renames = 0;
    await mock.module("node:fs/promises", () => ({
      ...real,
      writeFile: async (...args: Parameters<typeof writeFile>) => {
        await real.writeFile(...args);
        writes += 1;
        if (writes === 2) secondWriteDone.resolve();
      },
      rename: async (...args: Parameters<typeof fsPromises.rename>) => {
        renames += 1;
        const index = renames;
        if (index === 1) {
          firstRenameStarted.resolve();
          await releaseFirstRename.promise;
        }
        const result = await real.rename(...args);
        if (index === 2) secondRenameDone.resolve();
        return result;
      },
    }));
    try {
      const older = slow.command("one");
      await firstRenameStarted.promise;
      const newer = fast.command("two");
      await secondWriteDone.promise;
      await Promise.race([
        secondRenameDone.promise,
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
      releaseFirstRename.resolve();
      await Promise.all([older, newer]);
    } finally {
      releaseFirstRename.resolve();
      await mock.module("node:fs/promises", () => real);
    }

    expect(await readdir(agentDir)).toEqual(["opencode-go-switch.json"]);
    expect(JSON.parse(await readFile(join(agentDir, "opencode-go-switch.json"), "utf8"))).toEqual({ current: SECOND });
  });

  test("a rejected save does not wedge later saves in the queue", async () => {
    fakeGo(new Set());
    const real = { ...fsPromises };
    let failNext = true;
    await mock.module("node:fs/promises", () => ({
      ...real,
      rename: async (...args: Parameters<typeof fsPromises.rename>) => {
        if (failNext) {
          failNext = false;
          throw new Error("rename exploded");
        }
        return real.rename(...args);
      },
    }));
    try {
      const { command } = await startedWith(BOTH);
      await command("one");
      await command("two");
    } finally {
      await mock.module("node:fs/promises", () => real);
    }

    expect(await readdir(agentDir)).toEqual(["opencode-go-switch.json"]);
    expect(JSON.parse(await readFile(join(agentDir, "opencode-go-switch.json"), "utf8"))).toEqual({ current: SECOND });
  });

  test("aborting a request during a stalled limit usage read aborts promptly without switching accounts", async () => {
    const sent: Sent[] = [];
    const usageSignals: AbortSignal[] = [];
    let stallUsage = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname !== "opencode.ai") throw new Error(`unexpected host ${url.hostname}`);
      const key = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
      if (url.pathname.endsWith("/usage")) {
        if (stallUsage) {
          usageSignals.push(request.signal);
          return await new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
              once: true,
            });
          });
        }
        const open = { status: "ok", percent: 10, resetsAt: "2099-01-01T00:00:00.000Z" };
        const resetsAt = key === KEY_ONE ? "2098-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z";
        return Response.json({ usage: { rolling: open, weekly: open, monthly: { ...open, resetsAt } } });
      }
      sent.push({ path: url.pathname, headers: request.headers, body: await request.text() });
      return new Response(LIMIT, { status: 429, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const { registry, notifications, command } = await startedWith(BOTH);
    await command("one");
    notifications.length = 0;
    stallUsage = true;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15);
    const started = Date.now();
    const message = await registry
      .streamSimple(
        modelOf(registry),
        { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
        { signal: controller.signal },
      )
      .result();
    const elapsed = Date.now() - started;
    clearTimeout(timer);

    expect(elapsed).toBeLessThan(500);
    expect(message.stopReason).toBe("aborted");
    expect(usageSignals).toHaveLength(1);
    expect(usageSignals[0]?.aborted).toBe(true);
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_ONE}`]);
    expect(notifications).toEqual([]);
  });

  test("cancels the cloned request template body when base fetch throws in createSwitchingFetch", async () => {
    const harness = createHarness({
      accounts: [{ id: GO, label: "one", key: KEY_ONE }],
      stored: GO,
    });
    await harness.switcher.init();

    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"hello":"world"}'));
      },
      cancel() {
        cancelled++;
      },
    });
    const request = new Request("https://opencode.ai/zen/go/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer orig" },
      body: stream,
    });
    const switchingFetch = createSwitchingFetch(harness.switcher, GO, async (sent) => {
      void sent.body?.cancel();
      throw new Error("transport aborted");
    });

    await expect(switchingFetch(request)).rejects.toThrow("transport aborted");
    void request.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cancelled).toBe(1);
  });

  test("reuses a Request input without re-wrapping when init is undefined", async () => {
    const harness = createHarness({ accounts: [] });
    await harness.switcher.init();

    const request = new Request("https://opencode.ai/zen/go/v1/messages", { method: "POST", body: "{}" });
    let received: Request | undefined;
    const switchingFetch = createSwitchingFetch(harness.switcher, GO, async (sent) => {
      received = sent;
      return new Response("ok", { status: 200 });
    });

    await switchingFetch(request);
    expect(received).toBe(request);
  });

  test.each(["null", "[]", '{"current":123}', '{"current":""}'])(
    "malformed state file shape (%s) falls back to normal selection and is overwritten",
    async (raw) => {
      await writeFile(join(agentDir, "opencode-go-switch.json"), raw);
      const sent = fakeGo(new Set());
      const { registry } = await startedWith(BOTH);

      await ask(registry);

      expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_ONE}`]);
      expect(sent.map((request) => request.headers.get("authorization"))).not.toContain(`Bearer ${KEY_TWO}`);
      expect(JSON.parse(await readFile(join(agentDir, "opencode-go-switch.json"), "utf8"))).toEqual({ current: GO });
    },
  );

  test("registry.stream also wraps transport and retries on the next account", async () => {
    const limited = new Set<string>();
    const sent = fakeGo(limited);
    const { registry, notifications, command } = await startedWith(BOTH);
    await command();

    limited.add(KEY_ONE);
    await registry
      .stream(modelOf(registry), { messages: [{ role: "user", content: "hi", timestamp: 0 }] })
      .result();

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO}`,
    ]);
    expect(notifications.at(-1)).toBe("Now using two (one monthly limit)");
  });
});

describe("accounts", () => {
  test("logging in to the free slot adds a named account and offers the next slot", async () => {
    const sent = fakeGo(new Set());
    const { runtime, registry, command, tool } = await startedWith({ [GO]: credential(KEY_ONE, "one") });
    expect(await command()).toContain("OpenCode Go accounts (1 connected)");
    expect(registry.getProvider("opencode-go-3")).toBeUndefined();

    const answers: Record<string, string> = { text: " two ", secret: KEY_TWO };
    await runtime.login(SECOND, "api_key", {
      prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
      notify: () => undefined,
    });

    const selected = await tool({ select: "two" });
    expect(selected).toContain("current: two - explicitly selected");
    expect(selected).toContain("two (current) - eligible");
    expect(selected).toContain("monthly 10%");
    expect(selected).not.toContain("usage unknown");
    expect(registry.getProvider("opencode-go-3")).toBeDefined();
    await ask(registry);
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_TWO}`]);
  });

  test("logging in from zero accounts shows parsed usage on the first status check", async () => {
    fakeGo(new Set());
    const { runtime, command } = await startedWith({});
    expect(await command()).toContain("No OpenCode Go keys are connected");

    const answers: Record<string, string> = { text: "one", secret: KEY_ONE };
    await runtime.login(GO, "api_key", {
      prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
      notify: () => undefined,
    });

    const text = await command();
    expect(text).toContain("OpenCode Go accounts (1 connected)");
    expect(text).toContain("eligible");
    expect(text).toContain("monthly 10%");
    expect(text).not.toContain("usage unknown");
  });

  test("a newly logged-in account is discovered on exhaustion without calling /go-accounts", async () => {
    const limited = new Set<string>();
    const sent = fakeGo(limited);
    const { runtime, registry, notifications } = await startedWith({ [GO]: credential(KEY_ONE, "one") });

    await ask(registry);
    limited.add(KEY_ONE);
    const failed = await ask(registry);
    expect(failed.stopReason).toBe("error");
    expect(failed.errorMessage).toContain("Monthly usage limit reached");
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_ONE}`,
    ]);

    const answers: Record<string, string> = { text: "two", secret: KEY_TWO };
    await runtime.login(SECOND, "api_key", {
      prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
      notify: () => undefined,
    });

    const recovered = await ask(registry);
    expect(recovered.errorMessage ?? "").not.toContain("Monthly usage limit reached");
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO}`,
    ]);
    expect(notifications.at(-1)).toBe("Now using two (one monthly limit)");
  });

  test("an account behind a gap in the slots is still connected", async () => {
    fakeGo(new Set());
    const { command } = await startedWith({
      [GO]: credential(KEY_ONE, "one"),
      "opencode-go-4": credential(KEY_TWO, "four"),
    });

    const text = await command();

    expect(text).toContain("OpenCode Go accounts (2 connected)");
    expect(text).toContain("four - eligible");
  });

  test("an unnamed account goes by its provider id, and no key is ever printed", async () => {
    fakeGo(new Set());
    const { command } = await startedWith({ [GO]: credential(KEY_ONE), [SECOND]: credential(KEY_TWO) });

    const text = await command();

    expect(text).toContain(`${GO} - eligible`);
    expect(text).toContain(`${SECOND} - eligible`);
    expect(text).not.toContain(KEY_ONE);
    expect(text).not.toContain(KEY_TWO);
  });

  test("with no key connected the status says how to connect one", async () => {
    fakeGo(new Set());
    const { command } = await startedWith({});

    expect(await command()).toContain("No OpenCode Go keys are connected. Add one with /login opencode-go.");
  });

  test("logging out of extra slots prunes excess empty slots and keeps one free slot", async () => {
    fakeGo(new Set());
    const third = "opencode-go-3";
    const { runtime, registry, command } = await startedWith({
      [GO]: credential(KEY_ONE, "one"),
      [SECOND]: credential(KEY_TWO, "two"),
      [third]: credential("fake-key-three-4d5e6f", "three"),
    });

    expect(await command()).toContain("OpenCode Go accounts (3 connected)");
    expect(registry.getProvider(SECOND)).toBeDefined();
    expect(registry.getProvider(third)).toBeDefined();
    expect(registry.getProvider("opencode-go-4")).toBeDefined();

    await runtime.logout(SECOND);
    await runtime.logout(third);

    expect(await command()).toContain("OpenCode Go accounts (1 connected)");
    expect(registry.getProvider(SECOND)).toBeDefined();
    expect(registry.getProvider(third)).toBeUndefined();
    expect(registry.getProvider("opencode-go-4")).toBeUndefined();
  });

  test("getProviderAuth throwing skips unconfigured opencode-go and keeps configured slots with their last label", async () => {
    const empty = await createRuntime({});
    empty.registry.getProviderAuth = async () => {
      throw new Error("credential store unavailable");
    };
    const emptyAccounts = createPiAccounts(empty.registry);
    expect(await emptyAccounts.load()).toEqual([]);
    emptyAccounts.dispose();

    const configured = await createRuntime(BOTH);
    const accounts = createPiAccounts(configured.registry);
    expect(await accounts.load()).toEqual([
      { id: GO, label: "one", disabled: false },
      { id: SECOND, label: "two", disabled: false },
    ]);

    const originalGetProviderAuth = configured.registry.getProviderAuth.bind(configured.registry);
    configured.registry.getProviderAuth = async (id: string) => {
      if (id === SECOND) throw new Error("transient read failure");
      return originalGetProviderAuth(id);
    };

    expect(await accounts.load()).toEqual([
      { id: GO, label: "one", disabled: false },
      { id: SECOND, label: "two", disabled: false },
    ]);
    accounts.dispose();
  });

  test("aborted login signal cancels before prompting and between prompts", async () => {
    fakeGo(new Set());
    const { runtime, command } = await startedWith({ [GO]: credential(KEY_ONE, "one") });
    await command();

    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled before start"));
    let preCalls = 0;
    await expect(
      runtime.login(SECOND, "api_key", {
        signal: preAborted.signal,
        prompt: async () => {
          preCalls += 1;
          return KEY_TWO;
        },
        notify: () => undefined,
      }),
    ).rejects.toThrow("cancelled before start");
    expect(preCalls).toBe(0);

    const midAbort = new AbortController();
    const promptedTypes: string[] = [];
    await expect(
      runtime.login(SECOND, "api_key", {
        signal: midAbort.signal,
        prompt: async (prompt: AuthPrompt) => {
          promptedTypes.push(prompt.type);
          midAbort.abort(new Error("cancelled after label"));
          return "two";
        },
        notify: () => undefined,
      }),
    ).rejects.toThrow("cancelled after label");
    expect(promptedTypes).toEqual(["text"]);
  });

  test("an empty or whitespace stored key resolves to undefined", async () => {
    fakeGo(new Set());
    const { registry, command } = await startedWith({
      [GO]: credential(KEY_ONE, "one"),
      [SECOND]: credential("", "empty"),
      "opencode-go-3": credential("   ", "blank"),
    });

    const text = await command();
    expect(text).toContain("OpenCode Go accounts (1 connected)");
    expect(text).not.toContain("empty");
    expect(text).not.toContain("blank");
    expect(await registry.getProviderAuth(SECOND)).toBeUndefined();
    expect(await registry.getProviderAuth("opencode-go-3")).toBeUndefined();
  });

  test("re-logging into an invalid or exhausted slot clears prior state so it is chosen over unrotated blocked accounts", async () => {
    const THIRD = "opencode-go-3";
    const KEY_THREE = "fake-key-three-7c8d9e";
    const KEY_TWO_ROTATED = "fake-key-two-rotated-5e6f7a";
    const limited = new Set<string>([KEY_THREE]);
    const invalid = new Set<string>([KEY_TWO]);
    const sent = fakeGo(limited, invalid);
    const { runtime, registry, notifications, command, tool } = await startedWith({
      [GO]: credential(KEY_ONE, "one"),
      [SECOND]: credential(KEY_TWO, "two"),
      [THIRD]: credential(KEY_THREE, "three"),
    });

    const before = await command();
    expect(before).toContain("two - invalid key");
    expect(before).toContain("three - exhausted: monthly");
    expect(await tool({ select: "two" })).toContain('Refused: "two" has an invalid key');

    const answers: Record<string, string> = { text: "two", secret: KEY_TWO_ROTATED };
    await runtime.login(SECOND, "api_key", {
      prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
      notify: () => undefined,
    });

    limited.add(KEY_ONE);
    await ask(registry);

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO_ROTATED}`,
    ]);
    const after = await tool();
    expect(after).toContain("two (current)");
    expect(after).toContain("three - exhausted: monthly");
    expect(await tool({ select: "three" })).toContain('Refused: "three" is exhausted');

    const stored = await readFile(join(agentDir, "opencode-go-switch.json"), "utf8");
    const surfaces = [after, JSON.stringify(notifications), stored];
    for (const surface of surfaces) {
      for (const key of [KEY_ONE, KEY_TWO, KEY_THREE, KEY_TWO_ROTATED]) {
        expect(surface).not.toContain(key);
      }
      expect(surface).not.toMatch(/\b[0-9a-f]{64}\b/i);
    }
  });

  test("re-logging into an exhausted slot makes it immediately selectable via go_accounts", async () => {
    const KEY_TWO_ROTATED = "fake-key-two-rotated-3b4c5d";
    const limited = new Set<string>([KEY_TWO]);
    const sent = fakeGo(limited);
    const { runtime, registry, command, tool } = await startedWith(BOTH);

    await command();
    expect(await tool({ select: "two" })).toContain('Refused: "two" is exhausted');

    const answers: Record<string, string> = { text: "two", secret: KEY_TWO_ROTATED };
    await runtime.login(SECOND, "api_key", {
      prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
      notify: () => undefined,
    });

    const selected = await tool({ select: "two" });
    expect(selected).toContain("current: two - explicitly selected");
    expect(selected).toContain("two (current) - eligible");
    await ask(registry);
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_TWO_ROTATED}`]);
  });

  test("rejects login when the account name equals or contains the API key, without echoing it", async () => {
    fakeGo(new Set());
    const { runtime, command } = await startedWith({ [GO]: credential(KEY_ONE, "one") });

    for (const badLabel of [KEY_TWO, `personal ${KEY_TWO}`]) {
      const answers: Record<string, string> = { text: badLabel, secret: KEY_TWO };
      let caught: unknown;
      try {
        await runtime.login(SECOND, "api_key", {
          prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
          notify: () => undefined,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("Account name must not contain the API key");
      expect((caught as Error).message).not.toContain(KEY_TWO);
    }

    const status = await command();
    expect(status).toContain("OpenCode Go accounts (1 connected)");
    expect(status).not.toContain(KEY_TWO);
  });

  test("sanitizes multiline, tab, and ANSI escapes in account labels on login and load", async () => {
    fakeGo(new Set());
    const { runtime, command } = await startedWith({
      [GO]: credential(KEY_ONE, "\x1b[31mfirst\x1b[0m\n\taccount"),
    });

    const answers: Record<string, string> = {
      text: "\x1b[32msecond\x1b[0m\r\n\tline\x1b]8;;https://evil.test\x07!\x1b]8;;\x07",
      secret: KEY_TWO,
    };
    await runtime.login(SECOND, "api_key", {
      prompt: async (prompt: AuthPrompt) => answers[prompt.type] ?? "",
      notify: () => undefined,
    });

    const status = await command("second line!");
    expect(status).toContain("current: second line! - explicitly selected");
    expect(status).toContain("first account - eligible");
    expect(status).toContain("second line! (current) - ");
    expect(status).not.toContain("\x1b");
    expect(status).not.toContain("\t");
  });

  test("a non-string OPENCODE_GO_LABEL falls back to the slot id without crashing load", async () => {
    fakeGo(new Set());
    const odd = {
      type: "api_key",
      key: KEY_ONE,
      env: { OPENCODE_GO_LABEL: 123 },
    } as unknown as ApiKeyCredential;
    const runtime = await createRuntime({ [GO]: odd });
    const accounts = createPiAccounts(runtime.registry);
    expect(await accounts.load()).toEqual([{ id: GO, label: GO, disabled: false }]);
    accounts.dispose();
  });

  test("a non-string apiKey in an extra slot resolves as missing instead of leaving the slot selectable", async () => {
    fakeGo(new Set());
    const odd = {
      type: "api_key",
      key: 123,
      env: { OPENCODE_GO_LABEL: "odd" },
    } as unknown as ApiKeyCredential;
    const runtime = await createRuntime({ [GO]: credential(KEY_ONE, "one"), [SECOND]: odd });
    const extension = loadExtension(runtime.registry);
    await extension.start();

    expect(await runtime.registry.getProviderAuth(SECOND)).toBeUndefined();
    const text = await extension.command();
    expect(text).toContain("OpenCode Go accounts (1 connected)");
    expect(text).not.toContain("usage unknown");
    expect(text).not.toContain("odd");
    expect(await extension.tool({ select: "odd" })).toContain("Refused");
  });

  test("marks whitespace-only and newline-containing Pi keys invalid and fails over to the next valid account", async () => {
    const sent = fakeGo(new Set());
    const { registry, command } = await startedWith({
      [GO]: credential("   ", "blank"),
      [SECOND]: credential("bad\nkey", "broken"),
      "opencode-go-3": credential(KEY_TWO, "good"),
    });

    await ask(registry);

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_TWO}`]);
    const status = await command();
    expect(status).toContain("good (current) - eligible");
    expect(status).toContain("blank - invalid key");
    expect(status).toContain("broken - invalid key");
    expect(status).not.toContain("bad\nkey");
  });

  test("login refuses an empty API key and accepts a blank label using the slot id", async () => {
    fakeGo(new Set());
    const { runtime, command } = await startedWith({ [GO]: credential(KEY_ONE, "one") });
    await command();

    const emptyAnswers: Record<string, string> = { text: "two", secret: "   " };
    await expect(
      runtime.login(SECOND, "api_key", {
        prompt: async (prompt: AuthPrompt) => emptyAnswers[prompt.type] ?? "",
        notify: () => undefined,
      }),
    ).rejects.toThrow("No API key entered");

    const blankLabelAnswers: Record<string, string> = { text: "   ", secret: KEY_TWO };
    await runtime.login(SECOND, "api_key", {
      prompt: async (prompt: AuthPrompt) => blankLabelAnswers[prompt.type] ?? "",
      notify: () => undefined,
    });

    const text = await command();
    expect(text).toContain("OpenCode Go accounts (2 connected)");
    expect(text).toContain(`${SECOND} - `);
    expect(text).not.toContain(KEY_TWO);
  });

  test("a slot provider has no models and refuses stream and streamSimple", async () => {
    fakeGo(new Set());
    const { registry } = await startedWith({ [GO]: credential(KEY_ONE, "one") });
    const slot = registry.getProvider(SECOND);
    expect(slot).toBeDefined();
    expect(slot!.getModels()).toEqual([]);

    const model = modelOf(registry);
    const context = { messages: [] } as never;
    expect(() => slot!.stream(model, context)).toThrow(`${SECOND} only stores an account; use a model of ${GO}`);
    expect(() => slot!.streamSimple(model, context)).toThrow(`${SECOND} only stores an account; use a model of ${GO}`);
  });

  test("a getProviderAuth throw during load keeps the account listed and routes requests to the working account", async () => {
    const sent = fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const originalGetAuth = registry.getProviderAuth.bind(registry);
    registry.getProviderAuth = async (id: string) => {
      if (id === SECOND) throw new Error("keychain unavailable");
      return originalGetAuth(id);
    };

    const extension = loadExtension(registry);
    await extension.start();

    const text = await extension.command();
    expect(text).toContain("OpenCode Go accounts (2 connected)");
    expect(text).toContain("one - eligible");
    expect(text).toContain(`${SECOND} - usage unknown`);

    await ask(registry);
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_ONE}`]);
    expect(sent.map((request) => request.headers.get("authorization"))).not.toContain(`Bearer ${KEY_TWO}`);
  });

  test("supports up to 20 connected accounts and does not offer a 21st slot", async () => {
    fakeGo(new Set());
    const credentials: Record<string, ApiKeyCredential> = {
      [GO]: credential("fake-key-slot-1", "acc1"),
    };
    for (let i = 2; i <= 20; i++) {
      credentials[`${GO}-${i}`] = credential(`fake-key-slot-${i}`, `acc${i}`);
    }

    const { registry, command } = await startedWith(credentials);
    const text = await command();

    expect(text).toContain("OpenCode Go accounts (20 connected)");
    expect(registry.getProvider(`${GO}-20`)).toBeDefined();
    expect(registry.getProvider(`${GO}-21`)).toBeUndefined();
  });

  test("logging out removes the account and subsequent requests fall back to the remaining account", async () => {
    const sent = fakeGo(new Set());
    const { runtime, registry, command } = await startedWith(BOTH);

    expect(await command("two")).toContain("current: two - explicitly selected");
    await ask(registry);
    expect(sent.at(-1)!.headers.get("authorization")).toBe(`Bearer ${KEY_TWO}`);

    await runtime.logout(SECOND);
    const afterLogout = await command();
    expect(afterLogout).toContain("OpenCode Go accounts (1 connected)");
    expect(afterLogout).toContain("one");
    expect(afterLogout).not.toContain("two -");

    await ask(registry);
    expect(sent.at(-1)!.headers.get("authorization")).toBe(`Bearer ${KEY_ONE}`);
    expect(sent.at(-1)!.headers.get("authorization")).not.toBe(`Bearer ${KEY_TWO}`);
  });

  test("OPENCODE_API_KEY env fallback connects the primary account and switches to a slot on limit", async () => {
    process.env.OPENCODE_API_KEY = KEY_ONE;
    const limited = new Set<string>();
    const sent = fakeGo(limited);
    const { registry, command } = await startedWith({ [SECOND]: credential(KEY_TWO, "two") });

    const text = await command();
    expect(text).toContain("OpenCode Go accounts (2 connected)");
    expect(text).toContain(`${GO} - eligible`);
    expect(text).toContain("two - eligible");
    expect(text).not.toContain(KEY_ONE);

    await ask(registry);
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_ONE}`]);

    limited.add(KEY_ONE);
    await ask(registry);
    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO}`,
    ]);
  });
});

describe("provider registration", () => {
  test("keeps Pi's catalog and is undone when the session ends", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    const ids = registry.getAll().filter((model) => model.provider === GO).map((model) => model.id);
    const extension = loadExtension(registry);

    await extension.start();
    expect(registry.getProvider(GO)).not.toBe(before);
    expect(registry.getAll().filter((model) => model.provider === GO).map((model) => model.id)).toEqual(ids);
    expect(registry.getProvider(SECOND)).toBeDefined();

    await extension.stop();
    expect(registry.getProvider(GO)).toBe(before);
    expect(registry.getProvider(SECOND)).toBeUndefined();
  });

  test("a session started while the previous one is shutting down becomes active", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    const extension = loadExtension(registry);
    await extension.start();

    const stopping = extension.stop();
    const starting = extension.start();
    await Promise.all([stopping, starting]);
    expect(await extension.command()).toContain("OpenCode Go accounts (2 connected)");

    await extension.stop();
    expect(registry.getProvider(GO)).toBe(before);
  });

  test("a session stopped before its delayed start finishes stays inactive", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    const extension = loadExtension(registry);
    await extension.start();

    await Promise.all([extension.stop(), extension.start(), extension.stop()]);

    expect(await extension.command()).toBe("Go Switch is not active in this session.");
    expect(registry.getProvider(GO)).toBe(before);
  });

  test("shutting down restores Pi's provider while an account lookup never answers", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    registry.getProviderAuth = () => new Promise(() => undefined);
    const extension = loadExtension(registry);
    await extension.start();

    await extension.stop();

    expect(registry.getProvider(GO)).toBe(before);
    expect(registry.getProvider(SECOND)).toBeUndefined();
  }, 1_000);

  test.each([GO, "opencode-go-3"])("shutting down keeps a provider another extension registered later for %s", async (id) => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const extension = loadExtension(registry);
    await extension.start();
    await extension.command();
    const owned = registry.getProvider(id);
    if (owned === undefined) throw new Error(`expected a ${id} provider`);
    const foreign: Provider = { ...owned, name: "Foreign Provider" };
    registry.registerProvider(foreign);

    await extension.stop();

    expect(registry.getRegisteredNativeProvider(id)).toBe(foreign);
  });

  test("a child session on the same registry shares the parent's account and leaves it in place", async () => {
    const sent = fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const parent = loadExtension(registry);
    await parent.start();
    const child = loadExtension(registry);
    await child.start();

    expect(await child.command("two")).toContain("current: two");
    await child.stop();
    await ask(registry);

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${KEY_TWO}`]);
    expect(await parent.command()).toContain("current: two");
  });

  test("firing session_start twice then session_shutdown restores the provider, unregisters slots, stops polling, and routes notifications to the new UI", async () => {
    const intervals = trackIntervals();
    const limited = new Set<string>();
    fakeGo(limited);
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    const extension = loadExtension(registry);
    const secondNotifications: string[] = [];

    await extension.start();
    await extension.command();
    await ask(registry);
    expect(intervals.created).toHaveLength(1);
    expect(extension.notifications.at(-1)).toBe("Now using one (startup: earliest monthly reset)");

    await extension.start({ notify: (message: string) => secondNotifications.push(message) });
    expect(intervals.created).toHaveLength(1);
    expect(intervals.cleared).toEqual([]);

    const firstCountBeforeSwitch = extension.notifications.length;
    limited.add(KEY_ONE);
    await ask(registry);
    expect(secondNotifications).toEqual(["Now using two (one monthly limit)"]);
    expect(extension.notifications).toHaveLength(firstCountBeforeSwitch);

    await extension.stop();
    expect(registry.getProvider(GO)).toBe(before);
    expect(registry.getProvider(SECOND)).toBeUndefined();
    expect(registry.getProvider("opencode-go-3")).toBeUndefined();
    expect(intervals.cleared).toEqual([intervals.created[0]]);
  });

  test("parent shutting down before child keeps child switching until child also shuts down", async () => {
    const intervals = trackIntervals();
    const limited = new Set<string>();
    const sent = fakeGo(limited);
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    const parent = loadExtension(registry);
    const child = loadExtension(registry);

    await parent.start();
    await child.start();
    await parent.command();
    expect(intervals.created).toHaveLength(1);

    await parent.stop();
    expect(registry.getProvider(GO)).not.toBe(before);
    expect(registry.getProvider(SECOND)).toBeDefined();
    expect(intervals.cleared).toEqual([]);

    const parentCountAfterStop = parent.notifications.length;
    limited.add(KEY_ONE);
    await ask(registry);

    expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${KEY_ONE}`,
      `Bearer ${KEY_TWO}`,
    ]);
    expect(child.notifications.at(-1)).toBe("Now using two (one monthly limit)");
    expect(parent.notifications).toHaveLength(parentCountAfterStop);

    await child.stop();
    expect(registry.getProvider(GO)).toBe(before);
    expect(registry.getProvider(SECOND)).toBeUndefined();
    expect(registry.getProvider("opencode-go-3")).toBeUndefined();
    expect(intervals.cleared).toEqual([intervals.created[0]]);
  });

  test("a throwing UI in one session does not prevent notifying another active session on switch", async () => {
    const limited = new Set<string>();
    fakeGo(limited);
    const { registry } = await createRuntime(BOTH);
    const first = loadExtension(registry);
    const second = loadExtension(registry);

    await first.start({
      notify: () => {
        throw new Error("ui crashed");
      },
    });
    await second.start();
    await second.command();
    await ask(registry);

    limited.add(KEY_ONE);
    await ask(registry);

    expect(second.notifications.at(-1)).toBe("Now using two (one monthly limit)");
  });

  test("one unregisterProvider failure still unregisters remaining slots and the provider", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const before = registry.getProvider(GO);
    const extension = loadExtension(registry);

    await extension.start();
    await extension.command();
    expect(registry.getProvider(SECOND)).toBeDefined();
    expect(registry.getProvider("opencode-go-3")).toBeDefined();

    const attempted: string[] = [];
    const originalUnregister = registry.unregisterProvider.bind(registry);
    registry.unregisterProvider = (id: string) => {
      attempted.push(id);
      if (id === SECOND) throw new Error("unregister failed");
      originalUnregister(id);
    };

    await extension.stop();

    expect(attempted).toEqual([SECOND, "opencode-go-3", GO]);
    expect(registry.getProvider("opencode-go-3")).toBeUndefined();
    expect(registry.getProvider(GO)).toBe(before);
  });

  test("steps aside when a provider config override is already active", async () => {
    const sent = fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    registry.registerProvider(GO, { headers: { "x-other": "1" } });
    const extension = loadExtension(registry);
    await extension.start();

    const expected =
      "Go Switch is off: a custom opencode-go provider configuration (such as models.json or another extension) is already active.";
    expect(extension.notices).toEqual([{ message: expected, level: "warning" }]);
    expect(await extension.command()).toBe(expected);
    expect(extension.notices.at(-1)).toEqual({ message: expected, level: "warning" });
    expect(await extension.tool()).toBe(expected);
    expect(extension.complete("")).toBeNull();

    await extension.stop();
    await ask(registry);
    expect(sent[0]!.headers.get("x-other")).toBe("1");
    expect(await extension.tool()).toBe("Go Switch is not active in this session.");
  });

  test("leaves a pre-existing foreign slot provider untouched on start and dispose", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime({ [GO]: credential(KEY_ONE, "one") });
    const refuse = (): never => {
      throw new Error("foreign provider");
    };
    const foreign: Provider = {
      id: SECOND,
      name: "Foreign Provider",
      auth: {
        apiKey: {
          name: "Foreign API key",
          resolve: async () => undefined,
        },
      },
      getModels: () => [],
      stream: refuse,
      streamSimple: refuse,
    };
    registry.registerProvider(foreign);

    const extension = loadExtension(registry);
    await extension.start();
    await extension.command();

    expect(registry.getProvider(SECOND)).toBe(foreign);
    expect(registry.getProvider("opencode-go-3")).toBeDefined();

    await extension.stop();

    expect(registry.getProvider(SECOND)).toBe(foreign);
    expect(registry.getProvider("opencode-go-3")).toBeUndefined();
  });

  test("a foreign provider replacing an owned slot is left untouched and the next load drops that slot", async () => {
    const { registry } = await createRuntime(BOTH);
    const accounts = createPiAccounts(registry);
    expect((await accounts.load()).map(({ id }) => id)).toEqual([GO, SECOND]);
    const owned = registry.getProvider(SECOND);
    if (owned === undefined) throw new Error("expected an owned slot provider");
    const foreign: Provider = { ...owned, name: "Foreign Provider" };
    registry.registerProvider(foreign);

    expect((await accounts.load()).map(({ id }) => id)).toEqual([GO]);
    expect(registry.getRegisteredNativeProvider(SECOND)).toBe(foreign);
    expect(registry.getProvider(SECOND)).toBe(foreign);

    accounts.dispose();
    expect(registry.getProvider(SECOND)).toBe(foreign);
  });

  test("steps aside when another extension registers a native provider", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const original = registry.getProvider(GO);
    if (original === undefined) throw new Error("expected built-in opencode-go provider");
    registry.registerProvider({ ...original });
    const extension = loadExtension(registry);
    await extension.start();

    const expected = "Go Switch is off: another extension already replaces the opencode-go provider.";
    expect(extension.notices).toEqual([{ message: expected, level: "warning" }]);
    expect(await extension.command()).toBe(expected);
    expect(extension.notices.at(-1)).toEqual({ message: expected, level: "warning" });
    expect(await extension.tool()).toBe(expected);
  });

  test("steps aside when Pi has no opencode-go provider", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const withoutProvider = {
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => undefined,
      getProvider: () => undefined,
    } as unknown as ModelRegistry;
    const extension = loadExtension(withoutProvider);
    await extension.start();

    const expected = "Go Switch is off: Pi has no opencode-go provider in this session.";
    expect(extension.notices).toEqual([{ message: expected, level: "warning" }]);
    expect(await extension.command()).toBe(expected);
    expect(extension.notices.at(-1)).toEqual({ message: expected, level: "warning" });
    expect(await extension.tool()).toBe(expected);
    expect(extension.complete("")).toBeNull();
    expect(registry.getProvider(GO)).toBeDefined();
  });

  test("command and tool report inactive before session_start and after session_shutdown", async () => {
    fakeGo(new Set());
    const { registry } = await createRuntime(BOTH);
    const extension = loadExtension(registry);

    expect(await extension.command()).toBe("Go Switch is not active in this session.");
    expect(extension.notices.at(-1)).toEqual({
      message: "Go Switch is not active in this session.",
      level: "warning",
    });
    expect(await extension.tool()).toBe("Go Switch is not active in this session.");
    expect(extension.complete("")).toBeNull();

    await extension.start();
    expect(await extension.command()).toContain("OpenCode Go accounts (2 connected)");
    expect(await extension.tool()).toContain("OpenCode Go accounts (2 connected)");

    await extension.stop();
    expect(await extension.command()).toBe("Go Switch is not active in this session.");
    expect(await extension.tool()).toBe("Go Switch is not active in this session.");
  });
});

describe("command UX and shared contract", () => {
  test("notifies with info for status and switches, and warning for refusals", async () => {
    const limited = new Set([KEY_ONE]);
    fakeGo(limited);
    const { command, notices } = await startedWith(BOTH);

    await command();
    expect(notices.at(-1)?.level).toBe("info");

    await command("two");
    expect(notices.slice(-2)).toEqual([
      { message: "Now using two (explicitly selected)", level: "info" },
      { message: expect.stringContaining("current: two - explicitly selected"), level: "info" },
    ]);

    const unknown = await command("missing");
    expect(unknown).toStartWith("Refused: ");
    expect(notices.at(-1)).toEqual({ message: unknown, level: "warning" });

    const refused = await command("one");
    expect(refused).toStartWith("Refused: ");
    expect(notices.at(-1)).toEqual({ message: refused, level: "warning" });
  });

  test("tab-completes connected account labels by prefix without leaking keys", async () => {
    const limited = new Set([KEY_ONE]);
    fakeGo(limited);
    const { command, complete } = await startedWith(BOTH);
    await command();

    const all = complete("");
    expect(all).toEqual([
      { value: "one", label: "one", description: expect.stringContaining("exhausted: monthly") },
      { value: "two", label: "two", description: "eligible" },
    ]);
    expect(complete("  TW")).toEqual([{ value: "two", label: "two", description: "eligible" }]);
    expect(complete("o")).toEqual([
      { value: "one", label: "one", description: expect.stringContaining("exhausted: monthly") },
    ]);
    expect(complete("zzz")).toBeNull();
    expect(JSON.stringify(all)).not.toContain(KEY_ONE);
    expect(JSON.stringify(all)).not.toContain(KEY_TWO);
  });

  test("registers the shared go_accounts tool description and Pi tool annotations", async () => {
    fakeGo(new Set());
    const { toolDefinition } = await startedWith(BOTH);

    expect(toolDefinition).toEqual({
      name: "go_accounts",
      description: GO_ACCOUNTS_TOOL_DESCRIPTION,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    });
  });
});

describe("key redaction", () => {
  const SENTINEL_ONE = "sentinel-secret-key-pi-one-999";
  const SENTINEL_TWO = "sentinel-secret-key-pi-two-888";
  const SENTINELS = [SENTINEL_ONE, SENTINEL_TWO];
  const SENTINEL_BOTH = {
    [GO]: credential(SENTINEL_ONE, "one"),
    [SECOND]: credential(SENTINEL_TWO, "two"),
  };

  test("sentinel keys injected into getProviderAuth and fetch errors never leak into status, refusals, notifications, or state file", async () => {
    const { registry } = await createRuntime(SENTINEL_BOTH);
    const originalGetProviderAuth = registry.getProviderAuth.bind(registry);
    let failAuth = true;
    registry.getProviderAuth = (async (providerId: string) => {
      if (failAuth) throw new Error(`getProviderAuth failed for ${SENTINEL_ONE} / ${SENTINEL_TWO}`);
      return await originalGetProviderAuth(providerId);
    }) as typeof registry.getProviderAuth;

    globalThis.fetch = (async () => {
      throw new Error(`fetch exploded for ${SENTINEL_ONE} and ${SENTINEL_TWO}`);
    }) as unknown as typeof fetch;

    const extension = loadExtension(registry);
    await extension.start();

    const statusWhileAuthFails = await extension.tool();
    const unknownRefusal = await extension.tool({ select: "missing" });
    expect(unknownRefusal).toContain('Refused: no connected account is labelled "missing"');
    expectNoSecrets(SENTINELS, statusWhileAuthFails, unknownRefusal, extension.notifications);

    failAuth = false;
    const selectTwo = await extension.command("two");
    expect(selectTwo).toContain("current: two - explicitly selected");
    const persisted = await readFile(join(agentDir, "opencode-go-switch.json"), "utf8");
    expect(JSON.parse(persisted)).toEqual({ current: SECOND });
    expectNoSecrets(SENTINELS, selectTwo, persisted, extension.notifications);
  });

  test("refusals, notifications, and opencode-go-switch.json never contain sentinel keys after a limit switch", async () => {
    const limited = new Set<string>([SENTINEL_ONE]);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const key = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
      if (url.pathname.endsWith("/usage")) {
        const open = { status: "ok", percent: 10, resetsAt: LATER_RESET };
        const resetsAt = key === SENTINEL_ONE ? EARLIER_RESET : LATER_RESET;
        const monthly = limited.has(key)
          ? { status: "rate-limited", percent: 100, resetsAt }
          : { status: "ok", percent: 10, resetsAt };
        return Response.json({ usage: { rolling: open, weekly: open, monthly } });
      }
      return limited.has(key)
        ? new Response(LIMIT, { status: 429, headers: { "content-type": "application/json" } })
        : new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const { registry, command, tool, notifications } = await startedWith(SENTINEL_BOTH);
    await ask(registry);

    const exhaustedRefusal = await tool({ select: "one" });
    expect(exhaustedRefusal).toContain('Refused: "one" is exhausted');
    const cmdOutput = await command("nope");
    expect(cmdOutput).toContain('Refused: no connected account is labelled "nope"');

    const persisted = await readFile(join(agentDir, "opencode-go-switch.json"), "utf8");
    expect(JSON.parse(persisted)).toEqual({ current: SECOND });
    expectNoSecrets(SENTINELS, exhaustedRefusal, cmdOutput, notifications, persisted);
  });
});
