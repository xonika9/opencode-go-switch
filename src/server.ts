import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import {
  DEFAULT_FALLBACK_COOLDOWN_MS,
  DEFAULT_LIMIT_USAGE_BUDGET_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_USAGE_TIMEOUT_MS,
  VERSION,
} from "./defaults.ts";
import { Contract } from "./rpc.ts";
import { createSwitcher, sanitizeLabel } from "./switcher.ts";
import type { SwitcherOptions } from "./switcher.ts";
import type { AccountInfo } from "./types.ts";
import { DEFAULT_USAGE_URL, fetchUsage } from "./usage.ts";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];
type IntegrationConnection = Awaited<ReturnType<Context["integration"]["get"]>>["data"]["connections"][number];
type Disposable = { dispose: () => Promise<void> | void };

const STORAGE_KEY = "opencode-go-switch.current";

const toolInput = Schema.Struct({ select: Schema.optional(Schema.String) });

interface Options extends SwitcherOptions {
  readonly usageUrl: string;
  readonly integrationID: string;
  readonly providerID: string;
}

const MAX_TIMER_MS = 2_147_483_647;

function numberOption(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return fallback;
  return Math.floor(value);
}

function stringOption(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.trim() === "") return fallback;
  return value.trim();
}

export function readOptions(raw?: Readonly<Record<string, unknown>> | null): Options {
  const input = raw !== null && raw !== undefined && typeof raw === "object" ? raw : {};
  return {
    pollIntervalMs: numberOption(input.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 0, MAX_TIMER_MS),
    usageTimeoutMs: numberOption(input.usageTimeoutMs, DEFAULT_USAGE_TIMEOUT_MS, 1, MAX_TIMER_MS),
    fallbackCooldownMs: numberOption(input.fallbackCooldownMs, DEFAULT_FALLBACK_COOLDOWN_MS, 1, MAX_TIMER_MS),
    limitUsageBudgetMs: DEFAULT_LIMIT_USAGE_BUDGET_MS,
    usageUrl: stringOption(input.usageUrl, DEFAULT_USAGE_URL),
    integrationID: stringOption(input.integrationID, "opencode-go"),
    providerID: stringOption(input.providerID, "opencode-go"),
    version: VERSION,
    connectHint: "Add one under Integrations in OpenCode settings.",
  };
}

export default Plugin.define({
  id: "opencode-go-switch",
  async setup(ctx) {
    const options = readOptions(ctx.options);
    let connections = new Map<string, IntegrationConnection>();
    const disposers: Array<() => Promise<void> | void> = [];
    let emitSwitch: ((event: { label: string; reason: string }) => Promise<void>) | undefined;
    let disposed = false;
    let cleanedUp: Promise<void> | undefined;

    const switcher = createSwitcher({
      now: () => Date.now(),
      fetch: (request) => globalThis.fetch(request),
      options,
      loadAccounts: async (): Promise<readonly AccountInfo[]> => {
        if (disposed) return [];
        const result = await ctx.integration.get({ integrationID: options.integrationID });
        if (disposed) return [];
        const next = new Map<string, IntegrationConnection>();
        const infos: AccountInfo[] = [];
        for (const connection of result.data.connections) {
          if (connection.type !== "credential" || connection.method !== "key") continue;
          next.set(connection.id, connection);
          const label = typeof connection.label === "string" ? sanitizeLabel(connection.label) : "";
          infos.push({
            id: connection.id,
            label: label === "" ? connection.id : label,
            disabled: connection.status != null,
          });
        }
        if (disposed) return [];
        connections = next;
        return infos;
      },
      resolveKey: async (accountID) => {
        const connection = connections.get(accountID);
        if (connection === undefined) return undefined;
        const value = await ctx.integration.connection.resolve(connection);
        if (value?.type !== "key") return undefined;
        return { key: value.key, metadata: value.metadata };
      },
      readUsage: (credential, signal) =>
        fetchUsage(credential, {
          fetch: (url, init) => globalThis.fetch(url, init),
          url: options.usageUrl,
          timeoutMs: options.usageTimeoutMs,
          signal,
        }),
      activate: (accountID) => ctx.credential.activate({ credentialID: accountID }),
      loadCurrent: async () => {
        const value = await ctx.storage.get(STORAGE_KEY);
        return typeof value === "string" && value !== "" ? value : undefined;
      },
      saveCurrent: (accountID) => ctx.storage.set(STORAGE_KEY, accountID),
      notify: async (event) => {
        await emitSwitch?.(event);
      },
    });

    const cleanup = (): Promise<void> => {
      cleanedUp ??= (async () => {
        disposed = true;
        emitSwitch = undefined;
        await switcher.stop();
        connections.clear();
        const pending = disposers.splice(0);
        await Promise.allSettled(pending.map((dispose) => Promise.resolve().then(dispose)));
      })();
      return cleanedUp;
    };

    const addHook = async (register: () => Promise<Disposable>): Promise<void> => {
      const hook = await register();
      disposers.push(() => hook.dispose());
    };

    try {
      await addHook(() =>
        ctx.session.hook("http.request", (input) => switcher.onRequest(input), {
          providerID: options.providerID,
        }),
      );

      await addHook(() =>
        ctx.session.hook("http.response", (input) => switcher.onResponse(input), {
          providerID: options.providerID,
        }),
      );

      await addHook(() =>
        ctx.session.hook("retry", (input) => switcher.onRetry(input), {
          providerID: options.providerID,
        }),
      );

      const tool = await ctx.tool.transform((editor) => {
        editor.add({
          name: "go_accounts",
          description:
            "List OpenCode Go accounts with their 5h, weekly, and monthly usage, and show which account is current. Pass select with an account label to make that account current; an exhausted, cooling-down, disabled, or invalid-key account is refused.",
          input: toolInput,
          execute: async (value) => ({ content: await switcher.status(value.select) }),
        });
      });
      disposers.push(() => tool.dispose());

      const rpc = await Promise.resolve()
        .then(() => ctx.rpc.register(Contract, {}))
        .catch(() => undefined);
      if (rpc !== undefined) {
        emitSwitch = (event) => rpc.events.emit("switched", { label: event.label, reason: event.reason });
        disposers.push(() => rpc.dispose());
      }

      void switcher.start().catch(() => undefined);
    } catch (error) {
      await cleanup();
      throw error;
    }

    return cleanup;
  },
});
