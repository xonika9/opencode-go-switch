import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DEFAULT_FALLBACK_COOLDOWN_MS,
  DEFAULT_LIMIT_USAGE_BUDGET_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_USAGE_TIMEOUT_MS,
  VERSION,
} from "./defaults.js";
import { createSwitchingFetch } from "./fetch.js";
import { createPiAccounts, PROVIDER_ID, withNamedLogin } from "./pi-accounts.js";
import { formatSwitchNotice, GO_ACCOUNTS_TOOL_DESCRIPTION, isRefusal } from "./status.js";
import { createSwitcher } from "./switcher.js";
import type { Switcher } from "./switcher.js";
import { DEFAULT_USAGE_URL, fetchUsage } from "./usage.js";

/** Marks the wrapped provider with the shared owner record behind it, across separately loaded copies of this module. */
const OWNER = Symbol.for("opencode-go-switch.pi.owner");

type UI = ExtensionContext["ui"];

interface Session {
  readonly switcher: Switcher;
  readonly dispose: () => Promise<void>;
}

interface Owner {
  readonly switcher: Switcher;
  readonly attach: (ui: UI) => Session | undefined;
  readonly closing: () => Promise<void> | undefined;
}

type OwnedProvider = Provider & { readonly [OWNER]?: Owner };

const INACTIVE = "Go Switch is not active in this session.";
const CONFLICT_EXTENSION = `Go Switch is off: another extension already replaces the ${PROVIDER_ID} provider.`;
const CONFLICT_CONFIG = `Go Switch is off: a custom ${PROVIDER_ID} provider configuration (such as models.json or another extension) is already active.`;
const MISSING_PROVIDER = `Go Switch is off: Pi has no ${PROVIDER_ID} provider in this session.`;

const send = (request: Request): Promise<Response> => globalThis.fetch(request);

function statePath(): string {
  return join(getAgentDir(), "opencode-go-switch.json");
}

async function loadCurrent(): Promise<string | undefined> {
  const parsed: unknown = JSON.parse(await readFile(statePath(), "utf8"));
  const current = (parsed as { current?: unknown } | null)?.current;
  return typeof current === "string" && current !== "" ? current : undefined;
}

let saveGeneration = 0;
let saveQueue: Promise<void> = Promise.resolve();

function enqueueSave(work: () => Promise<void>): Promise<void> {
  const run = saveQueue.then(work, work);
  saveQueue = run.catch(() => undefined);
  return run;
}

/**
 * Replaces the file in one step, because several Pi processes may write it. The freshness check and
 * rename are serialized in-process, so an overtaken or reordered save cannot bring back an older choice.
 */
async function saveCurrent(accountID: string): Promise<void> {
  const generation = ++saveGeneration;
  const target = statePath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    if (generation !== saveGeneration) return;
    await writeFile(temporary, `${JSON.stringify({ current: accountID })}\n`, { mode: 0o600, flag: "wx" });
    await enqueueSave(async () => {
      if (generation !== saveGeneration) {
        await rm(temporary, { force: true });
        return;
      }
      await rename(temporary, target);
    });
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function wrapProvider(original: Provider, owner: Owner): OwnedProvider {
  const defaultFetch = createSwitchingFetch(owner.switcher, PROVIDER_ID, send);
  const transport = <T extends { fetch?: typeof globalThis.fetch } | undefined>(options: T): T => {
    const custom = options?.fetch;
    const fetch =
      custom === undefined
        ? defaultFetch
        : createSwitchingFetch(owner.switcher, PROVIDER_ID, (request: Request) => custom(request));
    return { ...options, fetch } as T;
  };
  const { apiKey } = original.auth;
  return {
    ...original,
    auth: apiKey === undefined ? original.auth : { ...original.auth, apiKey: withNamedLogin(apiKey) },
    stream: (model, context, options) => original.stream(model, context, transport(options)),
    streamSimple: (model, context, options) => original.streamSimple(model, context, transport(options)),
    [OWNER]: owner,
  };
}

type StartResult =
  | { readonly ok: true; readonly session: Session }
  | { readonly ok: false; readonly reason: string };

function createOwner(registry: ExtensionContext["modelRegistry"], original: Provider): Owner {
  const accounts = createPiAccounts(registry);
  const attachments = new Set<{ readonly ui: UI }>();
  let teardown: Promise<void> | undefined;

  const switcher = createSwitcher({
    now: () => Date.now(),
    fetch: send,
    options: {
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      usageTimeoutMs: DEFAULT_USAGE_TIMEOUT_MS,
      fallbackCooldownMs: DEFAULT_FALLBACK_COOLDOWN_MS,
      limitUsageBudgetMs: DEFAULT_LIMIT_USAGE_BUDGET_MS,
      version: VERSION,
      connectHint: `Add one with /login ${PROVIDER_ID}.`,
    },
    loadAccounts: () => accounts.load(),
    resolveKey: (accountID) => accounts.resolve(accountID),
    readUsage: (credential, signal) =>
      fetchUsage(credential, {
        fetch: (url, init) => globalThis.fetch(url, init),
        url: DEFAULT_USAGE_URL,
        timeoutMs: DEFAULT_USAGE_TIMEOUT_MS,
        signal,
      }),
    // Pi has no active credential among several; the transport alone decides.
    activate: async () => undefined,
    loadCurrent,
    saveCurrent,
    notify: (event) => {
      const message = formatSwitchNotice(event.label, event.reason);
      const seen = new Set<UI>();
      for (const { ui } of attachments) {
        if (seen.has(ui)) continue;
        seen.add(ui);
        try {
          ui.notify(message, "info");
        } catch {
          continue;
        }
      }
    },
  });

  const ignoreFailure = async (work: () => Promise<void> | void): Promise<void> => {
    try {
      await work();
    } catch {
      return;
    }
  };

  const close = (): Promise<void> => {
    teardown ??= (async () => {
      await ignoreFailure(() => switcher.stop());
      await ignoreFailure(() => accounts.dispose());
      await ignoreFailure(() => {
        if (registry.getRegisteredNativeProvider(PROVIDER_ID) === wrapped) {
          registry.unregisterProvider(PROVIDER_ID);
        }
      });
    })();
    return teardown;
  };

  const owner: Owner = {
    switcher,
    attach(ui) {
      if (teardown !== undefined) return undefined;
      const entry = { ui };
      attachments.add(entry);
      let disposing: Promise<void> | undefined;
      return {
        switcher,
        dispose() {
          disposing ??= (async () => {
            attachments.delete(entry);
            if (attachments.size === 0) await close();
          })();
          return disposing;
        },
      };
    },
    closing: () => teardown,
  };

  const wrapped = wrapProvider(original, owner);
  registry.registerProvider(wrapped);
  return owner;
}

function attachOrCreate(ctx: ExtensionContext, skipOwner?: Owner): StartResult {
  const registry = ctx.modelRegistry;
  const registered: OwnedProvider | undefined = registry.getRegisteredNativeProvider(PROVIDER_ID);
  const shared = registered?.[OWNER];
  if (shared !== undefined && shared !== skipOwner) {
    const attached = shared.attach(ctx.ui);
    if (attached !== undefined) return { ok: true, session: attached };
    return { ok: false, reason: INACTIVE };
  }
  if (registered !== undefined) {
    ctx.ui.notify(CONFLICT_EXTENSION, "warning");
    return { ok: false, reason: CONFLICT_EXTENSION };
  }
  if (registry.getRegisteredProviderConfig(PROVIDER_ID) !== undefined) {
    ctx.ui.notify(CONFLICT_CONFIG, "warning");
    return { ok: false, reason: CONFLICT_CONFIG };
  }
  const original = registry.getProvider(PROVIDER_ID);
  if (original === undefined) {
    ctx.ui.notify(MISSING_PROVIDER, "warning");
    return { ok: false, reason: MISSING_PROVIDER };
  }

  const owner = createOwner(registry, original);
  const session = owner.attach(ctx.ui);
  if (session === undefined) return { ok: false, reason: INACTIVE };
  void owner.switcher.start().catch(() => undefined);
  return { ok: true, session };
}

function startSession(ctx: ExtensionContext): StartResult | Promise<StartResult> {
  const registered: OwnedProvider | undefined = ctx.modelRegistry.getRegisteredNativeProvider(PROVIDER_ID);
  const shared = registered?.[OWNER];
  if (shared !== undefined) {
    const attached = shared.attach(ctx.ui);
    if (attached !== undefined) return { ok: true, session: attached };
    const pending = shared.closing();
    if (pending !== undefined) return pending.then(() => attachOrCreate(ctx, shared));
  }
  return attachOrCreate(ctx);
}

export default function goSwitch(pi: ExtensionAPI): void {
  let session: Session | undefined;
  let generation = 0;
  let inactiveReason = INACTIVE;

  const applyStart = (result: StartResult): void => {
    if (result.ok) {
      session = result.session;
      inactiveReason = INACTIVE;
    } else {
      session = undefined;
      inactiveReason = result.reason;
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    const token = ++generation;
    const previous = session;
    const next = startSession(ctx);
    if (next instanceof Promise) {
      session = undefined;
      inactiveReason = INACTIVE;
      await previous?.dispose();
      const started = await next;
      if (generation !== token) {
        if (started.ok) await started.session.dispose();
        return;
      }
      applyStart(started);
      return;
    }
    applyStart(next);
    await previous?.dispose();
  });

  pi.on("session_shutdown", async () => {
    ++generation;
    const ending = session;
    session = undefined;
    inactiveReason = INACTIVE;
    await ending?.dispose();
  });

  pi.registerCommand("go-accounts", {
    description: "Show OpenCode Go accounts and their usage; pass an account name to make it current",
    getArgumentCompletions: (argumentPrefix) => {
      if (session === undefined) return null;
      const prefix = argumentPrefix.trimStart().toLowerCase();
      const items = session.switcher
        .listAccounts()
        .filter((account) => account.label.toLowerCase().startsWith(prefix))
        .map((account) => ({
          value: account.label,
          label: account.label,
          description: account.state,
        }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      if (session === undefined) {
        ctx.ui.notify(inactiveReason, "warning");
        return;
      }
      const text = await session.switcher.status(args);
      ctx.ui.notify(text, isRefusal(text) ? "warning" : "info");
    },
  });

  pi.registerTool({
    name: "go_accounts",
    label: "Go accounts",
    description: GO_ACCOUNTS_TOOL_DESCRIPTION,
    parameters: Type.Object({ select: Type.Optional(Type.String()) }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (_toolCallID, params) => ({
      content: [
        { type: "text", text: session === undefined ? inactiveReason : await session.switcher.status(params.select) },
      ],
      details: undefined,
    }),
  });
}
