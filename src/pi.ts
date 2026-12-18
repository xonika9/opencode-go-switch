import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { formatSwitchNotice, GO_ACCOUNTS_TOOL_DESCRIPTION } from "./status.ts";
import { createSwitcher } from "./switcher.ts";
import type { Switcher } from "./switcher.ts";
import { DEFAULT_USAGE_URL, fetchUsage } from "./usage.ts";

/** Marks the wrapped provider with the switcher behind it, across separately loaded copies of this module. */
const OWNER = Symbol.for("opencode-go-switch.pi.owner");

type OwnedProvider = Provider & { readonly [OWNER]?: Switcher };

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

/** Replaces the file in one step, because several Pi processes may write it. */
async function saveCurrent(accountID: string): Promise<void> {
  const temporary = `${statePath()}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ current: accountID })}\n`, { mode: 0o600 });
    await rename(temporary, statePath());
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Pi's own provider with the switching transport underneath; catalog, protocols, and auth stay Pi's. */
function wrapProvider(original: Provider, switcher: Switcher): OwnedProvider {
  const transport = <T extends { fetch?: typeof globalThis.fetch } | undefined>(options: T): T => {
    const custom = options?.fetch;
    const base = custom === undefined ? send : (request: Request) => custom(request);
    return { ...options, fetch: createSwitchingFetch(switcher, PROVIDER_ID, base) } as T;
  };
  const { apiKey } = original.auth;
  return {
    ...original,
    auth: apiKey === undefined ? original.auth : { ...original.auth, apiKey: withNamedLogin(apiKey) },
    stream: (model, context, options) => original.stream(model, context, transport(options)),
    streamSimple: (model, context, options) => original.streamSimple(model, context, transport(options)),
    [OWNER]: switcher,
  };
}

interface Session {
  readonly switcher: Switcher;
  readonly dispose: () => Promise<void>;
}

type StartResult =
  | { readonly ok: true; readonly session: Session }
  | { readonly ok: false; readonly reason: string };

function startSession(ctx: ExtensionContext): StartResult {
  const registry = ctx.modelRegistry;
  const registered: OwnedProvider | undefined = registry.getRegisteredNativeProvider(PROVIDER_ID);
  const shared = registered?.[OWNER];
  // A child session in the same process: the parent owns the provider and its switcher.
  if (shared !== undefined) return { ok: true, session: { switcher: shared, dispose: async () => undefined } };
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

  const accounts = createPiAccounts(registry);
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
    readUsage: (credential) =>
      fetchUsage(credential, {
        fetch: (url, init) => globalThis.fetch(url, init),
        url: DEFAULT_USAGE_URL,
        timeoutMs: DEFAULT_USAGE_TIMEOUT_MS,
      }),
    // Pi has no active credential among several; the transport alone decides.
    activate: async () => undefined,
    loadCurrent,
    saveCurrent,
    notify: (event) => ctx.ui.notify(formatSwitchNotice(event.label, event.reason), "info"),
  });

  const wrapped = wrapProvider(original, switcher);
  registry.registerProvider(wrapped);
  void switcher.start().catch(() => undefined);

  return {
    ok: true,
    session: {
      switcher,
      async dispose() {
        await switcher.stop();
        accounts.dispose();
        if (registry.getRegisteredNativeProvider(PROVIDER_ID) === wrapped) registry.unregisterProvider(PROVIDER_ID);
      },
    },
  };
}

export default function goSwitch(pi: ExtensionAPI): void {
  let session: Session | undefined;
  let inactiveReason = INACTIVE;

  pi.on("session_start", (_event, ctx) => {
    const started = startSession(ctx);
    if (started.ok) {
      session = started.session;
      inactiveReason = INACTIVE;
    } else {
      session = undefined;
      inactiveReason = started.reason;
    }
  });

  pi.on("session_shutdown", async () => {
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
      ctx.ui.notify(text, text.startsWith("Refused: ") ? "warning" : "info");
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
