import type { ApiKeyAuth, AuthResult, Provider } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { normalizeKey, sanitizeLabel } from "./sanitize.js";
import type { AccountInfo } from "./types.js";

export const PROVIDER_ID = "opencode-go";
const MAX_ACCOUNTS = 20;
const LABEL_ENV = "OPENCODE_GO_LABEL";

type Registry = Pick<
  ModelRegistry,
  | "getProvider"
  | "getProviderAuth"
  | "getProviderAuthStatus"
  | "getRegisteredNativeProvider"
  | "getRegisteredProviderConfig"
  | "registerProvider"
  | "unregisterProvider"
>;

export function withNamedLogin(auth: ApiKeyAuth): ApiKeyAuth {
  return {
    ...auth,
    async login(interaction) {
      interaction.signal?.throwIfAborted();
      const rawLabel = await interaction.prompt({
        type: "text",
        message: "Account name (shown in /go-accounts)",
      });
      interaction.signal?.throwIfAborted();
      const rawKey = await interaction.prompt({ type: "secret", message: "OpenCode Go API key" });
      interaction.signal?.throwIfAborted();
      if (rawKey.trim() === "") throw new Error("No API key entered");
      const key = normalizeKey(rawKey);
      if (key === undefined) throw new Error("API key contains invalid characters");
      const label = sanitizeLabel(rawLabel);
      if (label.includes(key) || rawLabel.includes(key)) {
        throw new Error("Account name must not contain the API key");
      }
      return label === ""
        ? { type: "api_key", key }
        : { type: "api_key", key, env: { [LABEL_ENV]: label } };
    },
  };
}

function createSlot(id: string, number: number): Provider {
  const refuse = (): never => {
    throw new Error(`${id} only stores an account; use a model of ${PROVIDER_ID}`);
  };
  return {
    id,
    name: `OpenCode Go (account ${number})`,
    auth: {
      apiKey: withNamedLogin({
        name: "OpenCode Go API key",
        resolve: async ({ credential }) => {
          if (credential === undefined) return undefined;
          const key = credential.key;
          if (typeof key !== "string" || key.trim() === "") return undefined;
          return {
            auth: { apiKey: key },
            ...(credential.env === undefined ? {} : { env: credential.env }),
            source: "stored credential",
          };
        },
      }),
    },
    getModels: () => [],
    stream: refuse,
    streamSimple: refuse,
  };
}

/**
 * The Go accounts Pi has stored. Pi keeps one credential per provider, so accounts after the first live
 * under slot providers named `opencode-go-2`, `opencode-go-3`, and so on.
 */
export function createPiAccounts(registry: Registry) {
  const slots = new Map<string, Provider>();
  const labels = new Map<string, string>();

  function unregisterSlot(id: string): void {
    const owned = slots.get(id);
    if (owned === undefined) return;
    slots.delete(id);
    labels.delete(id);
    if (registry.getRegisteredNativeProvider(id) !== owned) return;
    try {
      registry.unregisterProvider(id);
    } catch {
      return;
    }
  }

  function syncSlots(): string[] {
    const connected: string[] = [];
    let offered = false;
    for (let number = 2; number <= MAX_ACCOUNTS; number++) {
      const id = `${PROVIDER_ID}-${number}`;
      const owned = slots.get(id);
      if (owned !== undefined && registry.getRegisteredNativeProvider(id) !== owned) {
        slots.delete(id);
        labels.delete(id);
      }
      const isOwned = slots.has(id);
      if (
        !isOwned &&
        (registry.getRegisteredNativeProvider(id) !== undefined ||
          registry.getRegisteredProviderConfig(id) !== undefined ||
          registry.getProvider(id) !== undefined)
      ) {
        continue;
      }
      const configured = registry.getProviderAuthStatus(id).configured;
      if (configured) connected.push(id);
      else if (offered) {
        unregisterSlot(id);
        continue;
      } else offered = true;
      if (isOwned) continue;
      const slot = createSlot(id, number);
      registry.registerProvider(slot);
      slots.set(id, slot);
    }
    return connected;
  }

  return {
    async load(): Promise<readonly AccountInfo[]> {
      const ids = [PROVIDER_ID, ...syncSlots()];
      const results = await Promise.all(
        ids.map(async (id): Promise<AccountInfo | undefined> => {
          let auth: AuthResult | undefined;
          try {
            auth = await registry.getProviderAuth(id);
          } catch {
            if (!registry.getProviderAuthStatus(id).configured) return undefined;
            return { id, label: labels.get(id) ?? id, disabled: false };
          }
          if (auth === undefined) {
            labels.delete(id);
            return undefined;
          }
          const raw = sanitizeLabel(auth.env?.[LABEL_ENV] ?? "");
          const label = raw === "" ? id : raw;
          labels.set(id, label);
          return { id, label, disabled: false };
        }),
      );
      return results.filter((info): info is AccountInfo => info !== undefined);
    },

    async resolve(id: string): Promise<{ key: string } | undefined> {
      const raw = (await registry.getProviderAuth(id))?.auth.apiKey;
      const key = raw === undefined ? undefined : normalizeKey(raw);
      return key === undefined ? undefined : { key };
    },

    dispose(): void {
      for (const id of [...slots.keys()]) unregisterSlot(id);
      labels.clear();
    },
  };
}
