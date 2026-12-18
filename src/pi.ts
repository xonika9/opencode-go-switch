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
} from "./defaults.ts";
import { createSwitchingFetch } from "./fetch.ts";
import { createPiAccounts, PROVIDER_ID, withNamedLogin } from "./pi-accounts.ts";
import { createSwitcher } from "./switcher.ts";
import type { Switcher } from "./switcher.ts";
import { DEFAULT_USAGE_URL, fetchUsage } from "./usage.ts";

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
const CONFLICT = `Go Switch is off: another extension already replaces the ${PROVIDER_ID} provider.`;

const send = (request: Request): Promise<Response> => globalThis.fetch(request);

function statePath(): string {
  return join(getAgentDir(), "opencode-go-switch.json");
}

async function loadCurrent(): Promise<string | undefined> {
  const parsed: unknown = JSON.parse(await readFile(statePath(), "utf8"));
  const current = (parsed as { current?: unknown } | null)?.current;
  return typeof current === "string" && current !== "" ? current : undefined;
}

/** Replaces the file in one step, because several Pi processes may write it. */
async function saveCurrent(accountID: string): Promise<void> {
  const target = statePath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, `${JSON.stringify({ current: accountID })}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Pi's own provider with the switching transport underneath; catalog, protocols, and auth stay Pi's. */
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
      const message = `Now using ${event.label} (${event.reason})`;
      const seen = new Set<UI>();
      for (const { ui } of attachments) {
        if (seen.has(ui)) continue;
        seen.add(ui);
        try {
          ui.notify(message, "info");
        } catch {
          // One session's UI failure must not prevent notifying other active sessions.
        }
      }
    },
  });

  const close = (): Promise<void> => {
    teardown ??= (async () => {
      try {
        await switcher.stop();
      } catch {
        // Continue cleanup even if stopping the switcher fails.
      }
      try {
        accounts.dispose();
      } catch {
        // Continue cleanup even if slot disposal fails.
      }
      try {
        if (registry.getRegisteredNativeProvider(PROVIDER_ID) === wrapped) {
          registry.unregisterProvider(PROVIDER_ID);
        }
      } catch {
        // Ignore provider unregistration errors during shutdown.
      }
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

function attachOrCreate(ctx: ExtensionContext, skipOwner?: Owner): Session | undefined {
  const registry = ctx.modelRegistry;
  const registered: OwnedProvider | undefined = registry.getRegisteredNativeProvider(PROVIDER_ID);
  const shared = registered?.[OWNER];
  if (shared !== undefined && shared !== skipOwner) {
    const attached = shared.attach(ctx.ui);
    if (attached !== undefined) return attached;
    return undefined;
  }
  if (registered !== undefined || registry.getRegisteredProviderConfig(PROVIDER_ID) !== undefined) {
    ctx.ui.notify(CONFLICT, "warning");
    return undefined;
  }
  const original = registry.getProvider(PROVIDER_ID);
  if (original === undefined) return undefined;

  const owner = createOwner(registry, original);
  const session = owner.attach(ctx.ui);
  void owner.switcher.start().catch(() => undefined);
  return session;
}

function startSession(ctx: ExtensionContext): Session | undefined | Promise<Session | undefined> {
  const registered: OwnedProvider | undefined = ctx.modelRegistry.getRegisteredNativeProvider(PROVIDER_ID);
  const shared = registered?.[OWNER];
  if (shared !== undefined) {
    const attached = shared.attach(ctx.ui);
    if (attached !== undefined) return attached;
    const pending = shared.closing();
    if (pending !== undefined) return pending.then(() => attachOrCreate(ctx, shared));
  }
  return attachOrCreate(ctx);
}

export default function goSwitch(pi: ExtensionAPI): void {
  let session: Session | undefined;
  let generation = 0;

  pi.on("session_start", async (_event, ctx) => {
    const token = ++generation;
    const previous = session;
    const next = startSession(ctx);
    if (next instanceof Promise) {
      session = undefined;
      await previous?.dispose();
      const started = await next;
      if (generation !== token) {
        await started?.dispose();
        return;
      }
      session = started;
      return;
    }
    session = next;
    await previous?.dispose();
  });

  pi.on("session_shutdown", async () => {
    ++generation;
    const ending = session;
    session = undefined;
    await ending?.dispose();
  });

  pi.registerCommand("go-accounts", {
    description: "Show OpenCode Go accounts and their usage; pass an account name to make it current",
    handler: async (args, ctx) => {
      ctx.ui.notify(session === undefined ? INACTIVE : await session.switcher.status(args), "info");
    },
  });

  pi.registerTool({
    name: "go_accounts",
    label: "Go accounts",
    description:
      "List OpenCode Go accounts with their 5h, weekly, and monthly usage, and show which account is current. Pass select with an account label to make that account current; an exhausted, cooling-down, disabled, or invalid-key account is refused.",
    parameters: Type.Object({ select: Type.Optional(Type.String()) }),
    execute: async (_toolCallID, params) => ({
      content: [
        { type: "text", text: session === undefined ? INACTIVE : await session.switcher.status(params.select) },
      ],
      details: undefined,
    }),
  });
}
