import { describe, expect, test } from "bun:test";
import { createSwitchingFetch } from "../src/fetch.js";
import type { RetryInput } from "../src/switcher.js";
import type { UsageCredential } from "../src/usage.js";
import { createHarness, DAY, expectNoSecrets, jsonRequest, keyOf, MINUTE, T0, usage, win } from "./support.js";

const provider = { providerID: "opencode-go" };

const allAccounts = [
  { id: "c9", label: "cooper9", key: "fake-key-cooper9-9f8e7d" },
  { id: "c95", label: "cooper95", key: "fake-key-cooper95-1a2b3c" },
  { id: "c99", label: "cooper99", key: "fake-key-cooper99-4d5e6f" },
];
const accounts = allAccounts.slice(0, 2);

const KEY_C9 = "fake-key-cooper9-9f8e7d";
const KEY_C95 = "fake-key-cooper95-1a2b3c";
const KEY_C99 = "fake-key-cooper99-4d5e6f";

function exhaustedMonthly(reset: number) {
  return { type: "usage" as const, usage: usage({ monthly: win(100, reset) }) };
}

function headroom(monthly: number, reset: number) {
  return { type: "usage" as const, usage: usage({ monthly: win(monthly, reset) }) };
}

function limitedWeekly(reset: number) {
  return { type: "usage" as const, usage: usage({ weekly: win(100, reset) }) };
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

async function sentWith(harness: ReturnType<typeof createHarness>) {
  const input = { model: provider, request: jsonRequest() };
  await harness.switcher.onRequest(input);
  return input;
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("choosing an account for a request", () => {
  test("the first request waits for the startup poll instead of taking an alphabetical unknown", async () => {
    const harness = createHarness({
      accounts,
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(85, T0 + 23 * DAY) },
      usageDelayMs: { c9: 25, c95: 25 },
      options: { usageTimeoutMs: 2_000 },
    });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(input);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "startup: earliest monthly reset" }]);
  });

  test("the first request goes out on the label order when the startup poll never answers", async () => {
    const harness = createHarness({ accounts, usageStalls: ["c9", "c95"], options: { usageTimeoutMs: 20 } });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(input);

    expect(keyOf(input.request.headers)).toBe(KEY_C9);
    expect(harness.stored()).toBe("c9");
    expect(harness.notifications).toEqual([{ label: "cooper9", reason: "startup: usage unknown" }]);
  }, 10_000);

  test("the first request reports startup: eligible when the chosen account has no usable monthly reset", async () => {
    const harness = createHarness({
      accounts,
      usage: {
        c9: exhaustedMonthly(T0 + 4 * DAY),
        c95: { type: "usage", usage: usage({ monthly: win(25, null) }) },
      },
    });
    await harness.switcher.init();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "startup: eligible" }]);
    expect(await harness.switcher.status()).toContain("current: cooper95 - startup: eligible");
  });

  test("two first requests at once pick and announce a single account", async () => {
    const harness = createHarness({
      accounts,
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(20, T0 + 23 * DAY) },
    });
    await harness.switcher.init();

    const [one, two] = await Promise.all([sentWith(harness), sentWith(harness)]);

    expect(keyOf(one.request.headers)).toBe(KEY_C95);
    expect(keyOf(two.request.headers)).toBe(KEY_C95);
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.saved).toEqual(["c95"]);
    expect(harness.notifications).toHaveLength(1);
    expect(await harness.switcher.status()).toContain("last switch: none → cooper95");
  });

  test("a monthly-exhausted current account switches before the request goes out", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 20 * DAY), c95: headroom(85, T0 + 10 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 monthly limit" }]);
    expect(await harness.switcher.status()).toContain("current: cooper95 - switched: cooper9 monthly limit");
  });

  test("stays on the current account when another one recovers", async () => {
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: exhaustedMonthly(T0 + DAY), c95: headroom(40, T0 + 10 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    harness.setNow(T0 + 2 * DAY);
    const first = await sentWith(harness);
    const second = await sentWith(harness);

    expect(keyOf(first.request.headers)).toBe(KEY_C95);
    expect(keyOf(second.request.headers)).toBe(KEY_C95);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);

    const text = await harness.switcher.status();
    expect(text).toContain("cooper9 - eligible");
    expect(text).toContain("current: cooper95 - sticky: still has headroom");

    harness.setUsage("c95", exhaustedMonthly(T0 + 30 * DAY));
    await harness.switcher.refresh();
    const third = await sentWith(harness);
    expect(keyOf(third.request.headers)).toBe(KEY_C9);
  });

  test("an empty account list leaves the request untouched", async () => {
    const harness = createHarness({ accounts: [] });
    await harness.switcher.init();

    const request = jsonRequest();
    const input = { model: provider, request };
    await harness.switcher.onRequest(input);

    expect(input.request).toBe(request);
    expect(harness.activated).toEqual([]);
  });

  test("leaves the request untouched when every account is exhausted", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + DAY), c95: exhaustedMonthly(T0 + DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const request = jsonRequest();
    const input = { model: provider, request };
    await harness.switcher.onRequest(input);

    expect(input.request).toBe(request);
    expect(harness.activated).toEqual([]);
  });

  test("a stored id that no longer exists falls back to the rule", async () => {
    const harness = createHarness({
      accounts,
      stored: "gone",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(85, T0 + 23 * DAY) },
    });
    await harness.switcher.init();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
  });

  test("replaces an x-api-key instead of adding an authorization header", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest("x-api-key") };
    await harness.switcher.onRequest(input);

    expect(input.request.headers.get("x-api-key")).toBe(KEY_C9);
    expect(input.request.headers.get("authorization")).toBeNull();
  });

  test("a limited x-goog-api-key request is retried with only the next account's key", async () => {
    const retried: Headers[] = [];
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(90, T0 + DAY), c95: headroom(20, T0 + 10 * DAY) },
      respond: (request) => {
        retried.push(request.headers);
        return new Response("ok");
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const request = new Request("https://opencode.ai/inference/go/google/v1beta/models/m:streamGenerateContent", {
      method: "POST",
      headers: { "x-goog-api-key": "opencode-managed" },
      body: "{}",
    });
    const input = { model: provider, request };
    await harness.switcher.onRequest(input);
    expect(input.request.headers.get("x-goog-api-key")).toBe(KEY_C9);

    harness.setUsage("c9", exhaustedMonthly(T0 + DAY));
    await harness.switcher.onResponse({ ...input, response: new Response("limit", { status: 429 }) });

    expect(retried.map((headers) => [headers.get("x-goog-api-key"), headers.get("authorization")])).toEqual([
      [KEY_C95, null],
    ]);
  });

  test("adds a bearer header when the request carries neither key header", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
    await harness.switcher.init();
    const input = {
      model: provider,
      request: new Request("https://opencode.ai/zen/go/v1/messages", { method: "POST", body: "{}" }),
    };
    await harness.switcher.onRequest(input);

    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_C9}`);
    expect(input.request.headers.get("x-api-key")).toBeNull();
  });

  test("sets both headers when the request carries both", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest("both") };
    await harness.switcher.onRequest(input);

    expect(input.request.headers.get("x-api-key")).toBe(KEY_C9);
    expect(input.request.headers.get("authorization")).toBe(`Bearer ${KEY_C9}`);
  });

  test("sets or deletes x-opencode-org-id when switching between org and personal credentials", async () => {
    const orgAccounts = [
      { id: "c9", label: "cooper9", key: KEY_C9, metadata: { orgID: "org-a" } },
      { id: "c95", label: "cooper95", key: KEY_C95, metadata: { orgID: "org-b" } },
      { id: "c99", label: "cooper99", key: KEY_C99 },
    ];
    const harness = createHarness({
      accounts: orgAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 10 * DAY),
        c95: headroom(20, T0 + 2 * DAY),
        c99: headroom(20, T0 + 5 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const firstRequest = new Request("https://opencode.ai/zen/go/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer opencode-managed", "x-opencode-org-id": "org-a" },
      body: "{}",
    });
    const first = { model: provider, request: firstRequest };
    await harness.switcher.onRequest(first);
    expect(keyOf(first.request.headers)).toBe(KEY_C95);
    expect(first.request.headers.get("x-opencode-org-id")).toBe("org-b");
    expect(harness.stored()).toBe("c95");

    harness.setUsage("c95", exhaustedMonthly(T0 + 2 * DAY));
    await harness.switcher.refresh();
    const secondRequest = new Request("https://opencode.ai/zen/go/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer opencode-managed", "x-opencode-org-id": "org-b" },
      body: "{}",
    });
    const second = { model: provider, request: secondRequest };
    await harness.switcher.onRequest(second);
    expect(keyOf(second.request.headers)).toBe(KEY_C99);
    expect(second.request.headers.get("x-opencode-org-id")).toBeNull();
    expect(harness.stored()).toBe("c99");
  });

  test("deletes x-opencode-org-id when target metadata.orgID is empty or not a valid header value", async () => {
    for (const badOrg of ["", "   ", "org-b\r\nX-Evil: 1", "org-b\n", "org-b\r", "org-b\0", "org\tb", "org-\x01b", "орг"]) {
      const harness = createHarness({
        accounts: [{ id: "c9", label: "cooper9", key: KEY_C9, metadata: { orgID: badOrg } }],
        stored: "c9",
      });
      await harness.switcher.init();

      const request = new Request("https://opencode.ai/zen/go/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer opencode-managed", "x-opencode-org-id": "org-a" },
        body: "{}",
      });
      const input = { model: provider, request };
      await harness.switcher.onRequest(input);

      expect(keyOf(input.request.headers)).toBe(KEY_C9);
      expect(input.request.headers.get("x-opencode-org-id")).toBeNull();
    }
  });

  test("never throws when the credential cannot be resolved", async () => {
    const harness = createHarness({ accounts: [accounts[0]!], unresolvable: ["c9"] });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(input);

    expect(input.request.headers.get("authorization")).toBe("Bearer opencode-managed");
  });

  test("skips an unresolvable candidate in onRequest without activating or notifying for it", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 20 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.setUnresolvable("c95", true);

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C99);
    expect(harness.stored()).toBe("c99");
    expect(harness.saved).toEqual(["c99"]);
    expect(harness.activated).toEqual(["c99"]);
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "cooper9 monthly limit" }]);
    const text = await harness.switcher.status();
    expect(text).toContain("cooper95 - invalid key");
    expect(text).toContain("cooper99 (current) - eligible");
  });

  test("marks whitespace-only and embedded-newline keys invalid without throwing and fails over to the next valid account", async () => {
    const harness = createHarness({
      accounts: [
        { id: "blank", label: "blank", key: "   " },
        { id: "newline", label: "newline", key: "bad\nkey" },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      stored: "blank",
      usage: { c95: headroom(20, T0 + 10 * DAY) },
    });
    await harness.switcher.init();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "blank invalid key" }]);
    expect(harness.reads).not.toContain("blank");
    expect(harness.reads).not.toContain("newline");

    const status = await harness.switcher.status();
    expect(status).toContain("cooper95 (current) - eligible");
    expect(status).toContain("blank - invalid key");
    expect(status).toContain("newline - invalid key");
    expect(status).not.toContain("bad\nkey");
  });

  test("does not switch, activate, or notify when all remaining candidates have invalid keys", async () => {
    const harness = createHarness({
      accounts: [
        { id: "blank", label: "blank", key: "   " },
        { id: "newline", label: "newline", key: "bad\nkey" },
      ],
      stored: "blank",
    });
    await harness.switcher.init();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe("opencode-managed");
    expect(harness.stored()).toBe("blank");
    expect(harness.saved).toEqual([]);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    const status = await harness.switcher.status();
    expect(status).toContain("blank (current) - invalid key");
    expect(status).toContain("newline - invalid key");
    expect(status).not.toContain("bad\nkey");
  });

  test("treats a non-string resolved key as invalid without crashing refresh or status", async () => {
    const harness = createHarness({
      accounts: [
        { id: "weird", label: "weird", key: KEY_C9 },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      stored: "weird",
      usage: { c95: headroom(20, T0 + 10 * DAY) },
      options: { pollIntervalMs: 0 },
      resolveKey: async (accountID, fallback) =>
        accountID === "weird" ? ({ key: 42 } as unknown as UsageCredential) : fallback(),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const text = await harness.switcher.status();
    expect(text).toContain("weird - invalid key");
    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(text).not.toContain("[object Object]");
  });

  test("trims surrounding whitespace and trailing newlines from resolved keys", async () => {
    const harness = createHarness({
      accounts: [{ id: "c9", label: "cooper9", key: `  ${KEY_C9}\r\n` }],
      stored: "c9",
    });
    await harness.switcher.init();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C9);
    expect(await harness.switcher.status()).not.toContain("invalid key");
  });

  test("skips an account with an invalid key during onResponse failover and retries on the next valid account", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: KEY_C9 },
        { id: "broken", label: "broken", key: "bad\nkey" },
        { id: "c99", label: "cooper99", key: KEY_C99 },
      ],
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
    });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    harness.setUsage("c9", exhaustedMonthly(T0 + 5 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C99]);
    expect(harness.stored()).toBe("c99");
    expect(harness.activated).toEqual(["c99"]);
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "cooper9 monthly limit" }]);
    const status = await harness.switcher.status();
    expect(status).toContain("cooper99 (current) - eligible");
    expect(status).toContain("broken - invalid key");
  });

  test("keyFor marks an account invalid when its key disappears after startup and switches to another account", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    harness.setKey("c9", undefined);
    const first = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(first);
    expect(keyOf(first.request.headers)).toBe(KEY_C95);
    expect(keyOf(first.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 invalid key" }]);
    expect(await harness.switcher.status()).toContain("cooper9 - invalid key");
  });

  test("switches away when the current account becomes disabled on refresh", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    harness.setDisabled("c9", true);
    await harness.switcher.refresh();
    expect(await harness.switcher.status()).toContain("current: cooper9 - disabled");

    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 disabled" }]);
    expect(await harness.switcher.status()).toContain("current: cooper95 - switched: cooper9 disabled");
  });

  test("a third connected account becomes a candidate after the next poll", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 20 * DAY), c95: exhaustedMonthly(T0 + 10 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = await sentWith(harness);
    expect(keyOf(first.request.headers)).toBe(KEY_C9);

    harness.addAccount({ id: "c99", label: "cooper99", key: KEY_C99 });
    harness.setUsage("c99", headroom(10, T0 + DAY));
    harness.setUsage("c9", exhaustedMonthly(T0 + 5 * DAY));
    await harness.switcher.refresh();

    const second = await sentWith(harness);
    expect(await harness.switcher.status()).toContain("cooper99");
    expect(keyOf(second.request.headers)).toBe(KEY_C99);
  });

  test("discovers a newly connected account on request exhaustion even with pollIntervalMs: 0", async () => {
    const harness = createHarness({
      accounts: [accounts[0]!],
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    harness.addAccount(accounts[1]!);
    const loadsBefore = harness.loadCount();

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 monthly limit" }]);
    expect(harness.loadCount() - loadsBefore).toBe(1);
  });

  test("removing the active account switches with its label and skips startup wait", async () => {
    const c95Started = Promise.withResolvers<void>();
    const releaseC95Poll = Promise.withResolvers<void>();
    const removedSynced = Promise.withResolvers<void>();
    let c95Blocked = false;
    let loadCalls = 0;

    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 10 * DAY), c95: headroom(30, T0 + 20 * DAY) },
      options: { usageTimeoutMs: 500, pollIntervalMs: 0 },
      loadAccounts: async (fallback) => {
        loadCalls += 1;
        const result = fallback();
        if (loadCalls === 2) removedSynced.resolve();
        return result;
      },
      readUsage: async (accountID, fallback) => {
        if (accountID === "c95" && !c95Blocked) {
          c95Blocked = true;
          c95Started.resolve();
          await releaseC95Poll.promise;
        }
        return fallback();
      },
    });
    await harness.switcher.init();
    await c95Started.promise;

    harness.removeAccount("c9");
    const pendingStatus = harness.switcher.status();
    await removedSynced.promise;

    const started = Date.now();
    const input = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(350);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 removed" }]);

    releaseC95Poll.resolve();
    await pendingStatus;
    const text = await harness.switcher.status();
    expect(text).toContain("current: cooper95 - switched: cooper9 removed");
    expect(text).toContain("last switch: cooper9 → cooper95, cooper9 removed");
  });

  test("re-enabling a disabled current account during forced-switch sync reuses it without self-switching", async () => {
    let disabled = false;
    const harness = createHarness({
      accounts: [{ id: "c9", label: "cooper9", key: KEY_C9 }],
      stored: "c9",
      usage: { c9: headroom(10, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
      loadAccounts: async () => [{ id: "c9", label: "cooper9", disabled }],
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    disabled = true;
    await harness.switcher.refresh();
    disabled = false;
    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C9);
    expect(harness.stored()).toBe("c9");
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    const text = await harness.switcher.status();
    expect(text).toContain("current: cooper9 - sticky: still has headroom");
    expect(text).toContain("last switch: none");
  });
});

describe("requests sent with the host's own key", () => {
  function hostRequest(key: string) {
    return {
      model: provider,
      request: new Request("https://opencode.ai/zen/go/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: "{}",
      }),
    };
  }

  async function blocked() {
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: { type: "invalid-key" }, c95: exhaustedMonthly(T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    return harness;
  }

  test.each([
    ["another account's key", KEY_C9],
    ["a key of no account", "fake-key-unlisted-000000"],
  ])("a 401 for %s leaves the exhausted current account exhausted", async (_name, key) => {
    const harness = await blocked();
    const input = hostRequest(key);
    const untouched = input.request;
    await harness.switcher.onRequest(input);
    expect(input.request).toBe(untouched);

    const response = new Response("unauthorized", { status: 401 });
    const answered = { ...input, response };
    await harness.switcher.onResponse(answered);

    expect(answered.response).toBe(response);
    expect(harness.sent).toEqual([]);
    expect(harness.switcher.listAccounts().map(({ id, state }) => [id, state.split(" ")[0]])).toEqual([
      ["c9", "invalid"],
      ["c95", "exhausted:"],
    ]);
  });

  test("a 401 for the current account's own key marks that account invalid", async () => {
    const harness = await blocked();
    const input = hostRequest(KEY_C95);
    await harness.switcher.onRequest(input);
    await harness.switcher.onResponse({ ...input, response: new Response("unauthorized", { status: 401 }) });

    expect(harness.switcher.listAccounts().find(({ id }) => id === "c95")?.state).toBe("invalid key");
  });

  test("a 401 on a consumed pass-through POST marks the key invalid and switches current to the best eligible account", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 15 * DAY),
        c95: { type: "usage", usage: usage({ weekly: win(100, T0 + DAY), monthly: win(20, T0 + 10 * DAY) }) },
        c99: { type: "usage", usage: usage({ weekly: win(100, T0 + DAY), monthly: win(20, T0 + 20 * DAY) }) },
      },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = hostRequest(KEY_C9);
    const untouched = input.request;
    await harness.switcher.onRequest(input);
    expect(input.request).toBe(untouched);

    await input.request.text();
    expect(input.request.bodyUsed).toBe(true);
    harness.setNow(T0 + 2 * DAY);

    const unauthorized = new Response("unauthorized", { status: 401 });
    const answered = { ...input, response: unauthorized };
    await harness.switcher.onResponse(answered);

    expect(answered.response).toBe(unauthorized);
    expect(harness.sent).toEqual([]);
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c9")?.state).toBe("invalid key");
    expect(harness.stored()).toBe("c95");
    expect(harness.stored()).not.toBe("c99");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 invalid key" }]);

    const next = await sentWith(harness);
    expect(keyOf(next.request.headers)).toBe(KEY_C95);
    expect(keyOf(next.request.headers)).not.toBe(KEY_C99);
  });

  test.each([429, 402] as const)(
    "a %i on a consumed pass-through POST records cooldown and switches current to the earliest monthly reset",
    async (status) => {
      const harness = createHarness({
        accounts: allAccounts,
        stored: "c9",
        usage: {
          c9: { type: "unavailable" },
          c95: { type: "usage", usage: usage({ weekly: win(100, T0 + DAY), monthly: win(20, T0 + 20 * DAY) }) },
          c99: { type: "usage", usage: usage({ weekly: win(100, T0 + DAY), monthly: win(20, T0 + 10 * DAY) }) },
        },
        options: { pollIntervalMs: 0 },
      });
      await harness.switcher.init();
      await harness.switcher.refresh();

      harness.setResolveThrowsFor("c9", true);
      const input = hostRequest(KEY_C9);
      const untouched = input.request;
      await harness.switcher.onRequest(input);
      expect(input.request).toBe(untouched);

      harness.setResolveThrowsFor("c9", false);
      await input.request.text();
      expect(input.request.bodyUsed).toBe(true);
      harness.setNow(T0 + 2 * DAY);

      const limited = new Response("limited", { status, headers: { "retry-after": "600" } });
      const answered = { ...input, response: limited };
      await harness.switcher.onResponse(answered);

      expect(answered.response).toBe(limited);
      expect(harness.sent).toEqual([]);
      expect(harness.switcher.listAccounts().find(({ id }) => id === "c9")?.state).toContain(
        `cooling down until ${new Date(T0 + 2 * DAY + 10 * MINUTE).toISOString()}`,
      );
      expect(harness.stored()).toBe("c99");
      expect(harness.stored()).not.toBe("c95");
      expect(harness.activated).toEqual(["c99"]);
      expect(harness.notifications).toEqual([{ label: "cooper99", reason: "cooper9 cooling down" }]);

      const next = await sentWith(harness);
      expect(keyOf(next.request.headers)).toBe(KEY_C99);
      expect(keyOf(next.request.headers)).not.toBe(KEY_C95);
    },
  );
});

describe("limits inside the response hook", () => {
  test("a weekly limit ends on the earliest-monthly-reset candidate in the same call", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(30, T0 + 3 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(60, T0 + DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(requestInput);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);
    const url = requestInput.request.url;
    const body = await requestInput.request.clone().text();

    harness.setUsage("c9", limitedWeekly(T0 + 2 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.key).toBe(KEY_C99);
    expect(harness.sent[0]?.url).toBe(url);
    expect(harness.sent[0]?.method).toBe("POST");
    expect(harness.sent[0]?.body).toBe(body);
    expect(harness.sent[0]?.redirect).toBe("manual");
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "cooper9 weekly limit" }]);
  });

  test("a 429 that fresh usage does not explain leaves the response alone", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    const limited = new Response("rate limited", { status: 429 });
    const responseInput = { model: provider, request: requestInput.request, response: limited };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response).toBe(limited);
    expect(harness.sent).toHaveLength(0);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    expect(harness.stored()).toBe("c9");
  });

  test("a window still flagged after its reset time switches instead of leaving the 429", async () => {
    const stale = { type: "usage" as const, usage: usage({ monthly: { percent: 100, limited: true, resetsAt: T0 - DAY } }) };
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: stale, c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((sent) => sent.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(await harness.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 15 * MINUTE).toISOString()}`,
    );
  });

  test("a 402 is handled like a 429", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("payment required", { status: 402 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
  });

  test("retries inside onResponse replace org-a with org-b and clear x-opencode-org-id for personal", async () => {
    const orgAccounts = [
      { id: "c9", label: "cooper9", key: KEY_C9, metadata: { orgID: "org-a" } },
      { id: "c95", label: "cooper95", key: KEY_C95, metadata: { orgID: "org-b" } },
      { id: "c99", label: "cooper99", key: KEY_C99 },
    ];
    let attempt = 0;
    const harness = createHarness({
      accounts: orgAccounts,
      stored: "c9",
      usage: {
        c9: headroom(30, T0 + 3 * DAY),
        c95: headroom(20, T0 + DAY),
        c99: headroom(20, T0 + 5 * DAY),
      },
      respond: () => {
        attempt += 1;
        if (attempt === 1) {
          harness.setUsage("c95", exhaustedMonthly(T0 + DAY));
          return new Response("limited", { status: 429 });
        }
        return new Response("ok", { status: 200 });
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);
    expect(requestInput.request.headers.get("x-opencode-org-id")).toBe("org-a");

    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => [entry.key, entry.headers.get("x-opencode-org-id")])).toEqual([
      [KEY_C95, "org-b"],
      [KEY_C99, null],
    ]);
  });

  test("marking an account with prior monthly 40% invalid via 401 clears stale usage in status", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: {
        c9: headroom(40, T0 + 10 * DAY),
        c95: headroom(20, T0 + 12 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    expect(await harness.switcher.status()).toContain("monthly 40%");

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", { type: "unavailable" });
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("unauthorized", { status: 401 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 invalid key" }]);

    const text = await harness.switcher.status();
    const cooper9Block = text.split("\n\n").find((block) => block.startsWith("cooper9 - "));
    expect(cooper9Block).toBeDefined();
    expect(cooper9Block).toContain("cooper9 - invalid key");
    expect(cooper9Block).toContain("5h unknown · weekly unknown · monthly unknown");
    expect(cooper9Block).toContain("monthly reset unknown");
    expect(cooper9Block).not.toContain("monthly 40%");
  });

  test("marking an account invalid via poll or limit usage read also clears prior usage", async () => {
    const polled = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(40, T0 + 10 * DAY), c95: headroom(20, T0 + 12 * DAY) },
    });
    await polled.switcher.init();
    await polled.switcher.refresh();
    polled.setUsage("c9", { type: "invalid-key" });
    await polled.switcher.refresh();

    const polledBlock = (await polled.switcher.status()).split("\n\n").find((b) => b.startsWith("cooper9"));
    expect(polledBlock).toContain("cooper9 (current) - invalid key");
    expect(polledBlock).toContain("5h unknown · weekly unknown · monthly unknown");
    expect(polledBlock).toContain("monthly reset unknown");
    expect(polledBlock).not.toContain("monthly 40%");

    const onLimit = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(40, T0 + 10 * DAY), c95: headroom(20, T0 + 12 * DAY) },
    });
    await onLimit.switcher.init();
    await onLimit.switcher.refresh();
    const req = await sentWith(onLimit);
    onLimit.setUsage("c9", { type: "invalid-key" });
    const limitResponse = {
      model: provider,
      request: req.request,
      response: new Response("limited", { status: 429 }),
    };
    await onLimit.switcher.onResponse(limitResponse);

    expect(limitResponse.response.status).toBe(200);
    expect(onLimit.sent.map((entry) => entry.key)).toEqual([KEY_C95]);

    const limitBlock = (await onLimit.switcher.status()).split("\n\n").find((b) => b.startsWith("cooper9 - "));
    expect(limitBlock).toContain("cooper9 - invalid key");
    expect(limitBlock).toContain("5h unknown · weekly unknown · monthly unknown");
    expect(limitBlock).toContain("monthly reset unknown");
    expect(limitBlock).not.toContain("monthly 40%");
  });

  test("a 403 changes nothing and is returned unchanged", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    const forbidden = new Response("forbidden", { status: 403 });
    const responseInput = { model: provider, request: requestInput.request, response: forbidden };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response).toBe(forbidden);
    expect(harness.sent).toHaveLength(0);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    expect(harness.stored()).toBe("c9");
  });

  test("a 403 on the retried account reaches OpenCode instead of the first limit", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      respond: () => new Response("forbidden", { status: 403 }),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const limited = new Response("rate limited", { status: 429 });
    const responseInput = { model: provider, request: requestInput.request, response: limited };
    await harness.switcher.onResponse(responseInput);

    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(responseInput.response).not.toBe(limited);
    expect(responseInput.response.status).toBe(403);
    expect(await responseInput.response.text()).toBe("forbidden");
  });

  test("a 429 on the retried account that its usage does not explain is the one returned", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      respond: () => new Response("second", { status: 429 }),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const responseInput = { ...requestInput, response: new Response("first", { status: 429 }) };
    await harness.switcher.onResponse(responseInput);

    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(await responseInput.response.text()).toBe("second");
  });

  test("a retry that receives a redirect returns it without following it", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      respond: () => new Response(null, { status: 302, headers: { location: "https://example.test/elsewhere" } }),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(302);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.redirect).toBe("manual");
  });

  test("all accounts exhausted: the first 429 stands", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + DAY), c95: exhaustedMonthly(T0 + 2 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const limited = new Response("rate limited", { status: 429 });
    const input = { model: provider, request: jsonRequest(), response: limited };
    await harness.switcher.onResponse(input);

    expect(input.response).toBe(limited);
    expect(harness.sent).toHaveLength(0);
  });

  test("discovers a newly connected account on 429 exhaustion even with pollIntervalMs: 0", async () => {
    const harness = createHarness({
      accounts: [accounts[0]!],
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    harness.setUsage("c9", exhaustedMonthly(T0 + 4 * DAY));
    harness.addAccount(accounts[1]!);

    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 monthly limit" }]);
  });

  test("onResponse syncs accounts at most once per request when every discovered account also fails", async () => {
    const harness = createHarness({
      accounts: [accounts[0]!],
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY) },
      options: { pollIntervalMs: 0 },
      respond: () => {
        harness.addAccount(allAccounts[2]!);
        return new Response("unauthorized", { status: 401 });
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.addAccount(accounts[1]!);

    const first = new Response("unauthorized", { status: 401 });
    const responseInput = { model: provider, request: requestInput.request, response: first };
    const loadsBefore = harness.loadCount();
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response).toBe(first);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.loadCount() - loadsBefore).toBe(1);
  });

  test("onRetry evaluates confirmed exhaustion at now + delay", async () => {
    const harness = createHarness({
      accounts: [accounts[0]!],
      usage: { c9: { type: "usage", usage: usage({ rolling: win(100, T0 + 10_000) }) } },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const afterReset: RetryInput = {
      error: { status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 15_000 },
    };
    await harness.switcher.onRetry(afterReset);
    expect(afterReset.decision).toEqual({ retry: true, delay: 15_000 });

    const beforeReset: RetryInput = {
      error: { status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 5_000 },
    };
    await harness.switcher.onRetry(beforeReset);
    expect(beforeReset.decision).toEqual({ retry: false });

    const invalidDelay: RetryInput = {
      error: { status: 429 },
      attempt: 1,
      decision: { retry: true, delay: Number.NaN },
    };
    await harness.switcher.onRetry(invalidDelay);
    expect(invalidDelay.decision).toEqual({ retry: false });

    const alreadyDeclined: RetryInput = {
      error: { status: 429 },
      attempt: 1,
      decision: { retry: false },
    };
    await harness.switcher.onRetry(alreadyDeclined);
    expect(alreadyDeclined.decision).toEqual({ retry: false });
  });

  test("onRetry syncs accounts so a newly connected account keeps the retry, and declines when every synced account stays out", async () => {
    const rescued = createHarness({
      accounts: [accounts[0]!],
      usage: { c9: exhaustedMonthly(T0 + DAY) },
      options: { pollIntervalMs: 0 },
    });
    await rescued.switcher.init();
    await rescued.switcher.refresh();
    rescued.addAccount(accounts[1]!);
    rescued.setUsage("c95", headroom(10, T0 + 5 * DAY));
    const loadsBefore = rescued.loadCount();
    const kept: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 1_000 } };
    await rescued.switcher.onRetry(kept);
    expect(kept.decision).toEqual({ retry: true, delay: 1_000 });
    expect(rescued.loadCount() - loadsBefore).toBe(1);

    const declinedHarness = createHarness({
      accounts: [allAccounts[0]!, { ...allAccounts[1]!, disabled: true }],
      usage: { c9: exhaustedMonthly(T0 + DAY) },
      options: { pollIntervalMs: 0 },
    });
    await declinedHarness.switcher.init();
    await declinedHarness.switcher.refresh();
    const declined: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 1_000 } };
    await declinedHarness.switcher.onRetry(declined);
    expect(declined.decision).toEqual({ retry: false });

    let hangLoads = false;
    const timedOut = createHarness({
      accounts: [allAccounts[0]!],
      usage: { c9: exhaustedMonthly(T0 + DAY) },
      options: { usageTimeoutMs: 30, pollIntervalMs: 0 },
      loadAccounts: async (fallback) => (hangLoads ? await new Promise(() => undefined) : fallback()),
    });
    await timedOut.switcher.init();
    await timedOut.switcher.refresh();
    hangLoads = true;
    const keptOnTimeout: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 1_000 } };
    await timedOut.switcher.onRetry(keptOnTimeout);
    expect(keptOnTimeout.decision).toEqual({ retry: true, delay: 1_000 });

    const failedSync = createHarness({
      accounts: [allAccounts[0]!],
      usage: { c9: exhaustedMonthly(T0 + DAY) },
      options: { pollIntervalMs: 0 },
    });
    await failedSync.switcher.init();
    await failedSync.switcher.refresh();
    failedSync.setLoadAccountsThrows(true);
    const keptOnFailure: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 1_000 } };
    await failedSync.switcher.onRetry(keptOnFailure);
    expect(keptOnFailure.decision).toEqual({ retry: true, delay: 1_000 });
  }, 2_000);

  test("onRetry syncs accounts before checking key rotations so a re-enabled rotated account keeps the retry", async () => {
    const rotatedKey = "fake-key-cooper95-rotated-100005";
    const harness = createHarness({
      accounts: [allAccounts[1]!],
      stored: "c95",
      usage: { c95: headroom(20, T0 + 10 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = await sentWith(harness);
    await harness.switcher.onResponse({ ...input, response: new Response("unauthorized", { status: 401 }) });
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c95")?.state).toBe("invalid key");

    harness.setDisabled("c95", true);
    await harness.switcher.refresh();
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c95")?.state).toBe("disabled");

    harness.setKey("c95", rotatedKey);
    harness.setDisabled("c95", false);
    const retry: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 10 } };
    await harness.switcher.onRetry(retry);

    expect(retry.decision).toEqual({ retry: true, delay: 10 });
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c95")?.state).toBe("usage unknown");
  }, 2_000);

  test("a limit's background refresh reads the other accounts without re-polling the account just checked", async () => {
    const exhausted = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await exhausted.switcher.init();
    await exhausted.switcher.refresh();
    const first = await sentWith(exhausted);
    exhausted.reads.length = 0;
    exhausted.setUsage("c9", exhaustedMonthly(T0 + DAY));

    await exhausted.switcher.onResponse({
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(exhausted.reads).toEqual(["c9", "c95"]);
    expect(exhausted.sent.map((entry) => entry.key)).toEqual([KEY_C95]);

    const unavailable = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await unavailable.switcher.init();
    await unavailable.switcher.refresh();
    const second = await sentWith(unavailable);
    unavailable.reads.length = 0;
    unavailable.setUsage("c9", { type: "unavailable" });

    await unavailable.switcher.onResponse({
      model: provider,
      request: second.request,
      response: new Response("rate limited", { status: 429 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(unavailable.reads).toEqual(["c9", "c95"]);
    expect(unavailable.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
  });

  test("a full refresh called during a limit's partial refresh still polls the excluded account", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      usageDelayMs: { c95: 25 },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const requestInput = await sentWith(harness);
    harness.reads.length = 0;
    harness.setUsage("c9", { type: "unavailable" });

    await harness.switcher.onResponse({
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
    });
    harness.setUsage("c9", headroom(10, T0 + 2 * DAY));
    await harness.switcher.refresh();

    expect(harness.reads.filter((id) => id === "c9")).toHaveLength(2);
    harness.setNow(T0 + 61 * MINUTE);
    expect(await harness.switcher.status()).toContain("cooper9 - eligible");
  });

  test("a poll interval of 0 starts no background polling", async () => {
    const harness = createHarness({ accounts, options: { pollIntervalMs: 0 } });
    await harness.switcher.start();
    await harness.switcher.refresh();
    const afterStart = harness.reads.length;
    expect(afterStart).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(harness.reads.length).toBe(afterStart);
    await harness.switcher.stop();
  });

  test("with usage unreachable a limit still switches and cools down for the fallback cooldown", async () => {
    const harness = createHarness({ accounts, stored: "c9", usageThrows: true });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    const text = await harness.switcher.status();
    expect(text).toContain(`cooper9 - cooling down until ${new Date(T0 + 15 * MINUTE).toISOString()}`);
  });

  test("Retry-After sets the cooldown, in seconds and as a date", async () => {
    const seconds = createHarness({ accounts, stored: "c9", usageThrows: true });
    await seconds.switcher.init();
    const first = await sentWith(seconds);
    await seconds.switcher.onResponse({
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "60" } }),
    });
    expect(await seconds.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + MINUTE).toISOString()}`,
    );

    const dated = createHarness({ accounts, stored: "c9", usageThrows: true });
    await dated.switcher.init();
    const second = await sentWith(dated);
    await dated.switcher.onResponse({
      model: provider,
      request: second.request,
      response: new Response("rate limited", {
        status: 429,
        headers: { "retry-after": new Date(T0 + 5 * MINUTE).toUTCString() },
      }),
    });
    expect(await dated.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 5 * MINUTE).toISOString()}`,
    );
  });

  test("concurrent 429/402 responses with a shorter Retry-After or fallback cooldown never shorten an existing cooldown", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: { type: "unavailable" },
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { fallbackCooldownMs: 15 * MINUTE, pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = await sentWith(harness);
    const second = await sentWith(harness);
    const third = await sentWith(harness);
    const fourth = await sentWith(harness);
    expect(keyOf(first.request.headers)).toBe(KEY_C9);
    expect(keyOf(second.request.headers)).toBe(KEY_C9);
    expect(keyOf(third.request.headers)).toBe(KEY_C9);
    expect(keyOf(fourth.request.headers)).toBe(KEY_C9);

    await harness.switcher.onResponse({
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
    });
    expect(harness.stored()).toBe("c95");
    expect(harness.stored()).not.toBe("c99");
    expect(await harness.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 60 * MINUTE).toISOString()}`,
    );

    await harness.switcher.onResponse({
      model: provider,
      request: second.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "5" } }),
    });
    await harness.switcher.onResponse({
      model: provider,
      request: third.request,
      response: new Response("payment required", { status: 402 }),
    });

    expect(await harness.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 60 * MINUTE).toISOString()}`,
    );

    harness.setNow(T0 + 20 * MINUTE);
    expect(await harness.switcher.status("cooper9")).toContain('Refused: "cooper9" is cooling down');
    harness.setUsage("c95", exhaustedMonthly(T0 + 5 * DAY));
    await harness.switcher.refresh();
    const afterShortWouldExpire = await sentWith(harness);
    expect(keyOf(afterShortWouldExpire.request.headers)).toBe(KEY_C99);
    expect(keyOf(afterShortWouldExpire.request.headers)).not.toBe(KEY_C9);

    await harness.switcher.onResponse({
      model: provider,
      request: fourth.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "7200" } }),
    });
    expect(await harness.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 20 * MINUTE + 120 * MINUTE).toISOString()}`,
    );
  });

  test("Retry-After of 0 or a past HTTP date falls back to fallbackCooldownMs and blocks the limited account", async () => {
    for (const header of ["0", new Date(T0 - MINUTE).toUTCString()]) {
      const harness = createHarness({
        accounts,
        stored: "c9",
        usage: { c9: { type: "unavailable" }, c95: headroom(20, T0 + 5 * DAY) },
        options: { pollIntervalMs: 0 },
      });
      await harness.switcher.init();
      await harness.switcher.refresh();

      const first = await sentWith(harness);
      expect(keyOf(first.request.headers)).toBe(KEY_C9);
      const responseInput = {
        model: provider,
        request: first.request,
        response: new Response("rate limited", { status: 429, headers: { "retry-after": header } }),
      };
      await harness.switcher.onResponse(responseInput);

      expect(responseInput.response.status).toBe(200);
      expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
      expect(harness.stored()).toBe("c95");
      expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 cooling down" }]);
      expect(await harness.switcher.status()).toContain(
        `cooper9 - cooling down until ${new Date(T0 + 15 * MINUTE).toISOString()}`,
      );

      const next = await sentWith(harness);
      expect(keyOf(next.request.headers)).toBe(KEY_C95);

      harness.setUsage("c95", exhaustedMonthly(T0 + 5 * DAY));
      await harness.switcher.refresh();
      const blocked = await sentWith(harness);
      expect(keyOf(blocked.request.headers)).toBe("opencode-managed");
    }
  });

  test("clock advancing during a limit usage read bases cooldownUntil on the post-wait timestamp", async () => {
    let advanceOnRead = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: { type: "unavailable" }, c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
      onReadUsage: (accountID) => {
        if (advanceOnRead && accountID === "c9") {
          advanceOnRead = false;
          harness.setNow(T0 + 2_000);
        }
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = await sentWith(harness);
    advanceOnRead = true;
    const responseInput = {
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 cooling down" }]);
    expect(await harness.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 3_000).toISOString()}`,
    );

    harness.setNow(T0 + 2_500);
    harness.setUsage("c95", exhaustedMonthly(T0 + 5 * DAY));
    await harness.switcher.refresh();
    const stillCooling = await sentWith(harness);
    expect(keyOf(stillCooling.request.headers)).toBe("opencode-managed");

    harness.setNow(T0 + 3_000);
    const recovered = await sentWith(harness);
    expect(keyOf(recovered.request.headers)).toBe(KEY_C9);
  });

  test("clock advancing past a flagged window's reset during a limit usage read still enters cooldown", async () => {
    let advanceOnRead = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
      onReadUsage: (accountID) => {
        if (advanceOnRead && accountID === "c9") {
          advanceOnRead = false;
          harness.setNow(T0 + 2_000);
        }
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = await sentWith(harness);
    harness.setUsage("c9", {
      type: "usage",
      usage: usage({ rolling: { percent: 100, limited: true, resetsAt: T0 + 1_000 } }),
    });
    advanceOnRead = true;
    const responseInput = {
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 cooling down" }]);
    expect(await harness.switcher.status()).toContain(
      `cooper9 - cooling down until ${new Date(T0 + 2_000 + 15 * MINUTE).toISOString()}`,
    );
  });

  test("a successful usage read does not end a Retry-After cooldown early", async () => {
    const harness = createHarness({ accounts, stored: "c9", usage: { c95: headroom(20, T0 + 5 * DAY) } });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    await harness.switcher.onResponse({
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
    });
    harness.setUsage("c9", headroom(20, T0 + 2 * DAY));
    await harness.switcher.refresh();

    const cooling = `cooper9 - cooling down until ${new Date(T0 + 60 * MINUTE).toISOString()}`;
    expect(await harness.switcher.status()).toContain(cooling);
    expect(await harness.switcher.status("cooper9")).toContain('Refused: "cooper9" is cooling down');
    expect(harness.stored()).toBe("c95");

    harness.setNow(T0 + 61 * MINUTE);
    expect(await harness.switcher.status()).toContain("cooper9 - eligible");
  });

  test("a usage read slower than its budget counts as unreachable", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c95: headroom(20, T0 + 5 * DAY) },
      usageStalls: ["c9"],
      options: { limitUsageBudgetMs: 20 },
    });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    const started = Date.now();
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(15);
    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 cooling down" }]);
  }, 10_000);

  test("limitUsageBudgetMs timeout aborts the usage fetch signal and skips background refresh", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { limitUsageBudgetMs: 20, pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.reads.length = 0;
    harness.readSignals.length = 0;
    harness.setStall("c9", true);

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(harness.reads).toEqual(["c9"]);
    expect(harness.readSignals).toHaveLength(1);
    expect(harness.readSignals[0]?.signal?.aborted).toBe(true);
    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
  }, 10_000);

  test("after one usage read runs out its budget, later accounts in the same request skip the wait", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usageStalls: ["c9", "c95", "c99"],
      options: { limitUsageBudgetMs: 50 },
      respond: () => new Response("rate limited", { status: 429 }),
    });
    await harness.switcher.init();
    await waitFor(() => harness.reads.length >= allAccounts.length, 1_000);

    const requestInput = await sentWith(harness);
    harness.reads.length = 0;
    const first = new Response("rate limited", { status: 429 });
    const started = Date.now();
    const responseInput = { model: provider, request: requestInput.request, response: first };
    await harness.switcher.onResponse(responseInput);
    const elapsed = Date.now() - started;

    expect(harness.reads).toEqual(["c9"]);
    expect(harness.sent.map((sent) => sent.key)).toEqual([KEY_C95, KEY_C99]);
    expect(responseInput.response).toBe(first);
    expect(elapsed).toBeGreaterThanOrEqual(35);
    expect(elapsed).toBeLessThan(1_000);
  }, 10_000);

  test("two parallel failures switch once and both retry on the new account", async () => {
    const harness = createHarness({ accounts, stored: "c9", usageThrows: true });
    await harness.switcher.init();

    const first = await sentWith(harness);
    const second = await sentWith(harness);
    const firstResponse = {
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429 }),
    };
    const secondResponse = {
      model: provider,
      request: second.request,
      response: new Response("rate limited", { status: 429 }),
    };

    await Promise.all([
      harness.switcher.onResponse(firstResponse),
      harness.switcher.onResponse(secondResponse),
    ]);

    expect(firstResponse.response.status).toBe(200);
    expect(secondResponse.response.status).toBe(200);
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.saved).toEqual(["c95"]);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95, KEY_C95]);
  });

  test("three parallel 429s on the same account share one limit usage read and all switch to cooper95", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      usageDelayMs: { c9: 30 },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = await sentWith(harness);
    const second = await sentWith(harness);
    const third = await sentWith(harness);
    harness.reads.length = 0;
    harness.setUsage("c9", exhaustedMonthly(T0 + DAY));

    const firstResponse = {
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429 }),
    };
    const secondResponse = {
      model: provider,
      request: second.request,
      response: new Response("rate limited", { status: 429 }),
    };
    const thirdResponse = {
      model: provider,
      request: third.request,
      response: new Response("rate limited", { status: 429 }),
    };

    await Promise.all([
      harness.switcher.onResponse(firstResponse),
      harness.switcher.onResponse(secondResponse),
      harness.switcher.onResponse(thirdResponse),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(firstResponse.response.status).toBe(200);
    expect(secondResponse.response.status).toBe(200);
    expect(thirdResponse.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95, KEY_C95, KEY_C95]);
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.saved).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 monthly limit" }]);
    expect(harness.reads).toEqual(["c9", "c95"]);
  });

  test("aborting one of two parallel 429s keeps their shared usage read alive for the other", async () => {
    const gate = Promise.withResolvers<void>();
    let gated = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
      onReadUsage: async (accountID) => {
        if (gated && accountID === "c9") await gate.promise;
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const controller = new AbortController();
    const first = { model: provider, request: jsonRequest("authorization", controller.signal) };
    await harness.switcher.onRequest(first);
    const second = await sentWith(harness);
    harness.readSignals.length = 0;
    harness.setUsage("c9", exhaustedMonthly(T0 + DAY));
    gated = true;

    const firstLimit = new Response("rate limited", { status: 429 });
    const firstResponse = { ...first, response: firstLimit };
    const secondResponse = { ...second, response: new Response("rate limited", { status: 429 }) };
    const firstDone = harness.switcher.onResponse(firstResponse);
    const secondDone = harness.switcher.onResponse(secondResponse);
    await waitFor(() => harness.readSignals.length > 0);
    controller.abort();
    await firstDone;

    expect(harness.readSignals).toHaveLength(1);
    expect(harness.readSignals[0]?.signal?.aborted).toBe(false);
    gate.resolve();
    await secondDone;
    expect(firstResponse.response).toBe(firstLimit);
    expect(secondResponse.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
  });

  test("a 401 during a parallel 429's usage read keeps the account invalid", async () => {
    const gate = Promise.withResolvers<void>();
    let gated = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
      onReadUsage: async (accountID) => {
        if (!gated || accountID !== "c9") return;
        gated = false;
        await gate.promise;
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const limited = await sentWith(harness);
    const rejected = await sentWith(harness);
    const late = await sentWith(harness);
    harness.reads.length = 0;
    gated = true;

    const limitedResponse = { ...limited, response: new Response("rate limited", { status: 429 }) };
    const limitedDone = harness.switcher.onResponse(limitedResponse);
    await waitFor(() => harness.reads.includes("c9"));
    await harness.switcher.onResponse({ ...rejected, response: new Response("unauthorized", { status: 401 }) });
    const stateOfC9 = () => harness.switcher.listAccounts().find(({ id }) => id === "c9")?.state;
    expect(stateOfC9()).toBe("invalid key");

    gate.resolve();
    await limitedDone;
    expect(stateOfC9()).toBe("invalid key");
    expect(limitedResponse.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95, KEY_C95]);

    // A read started after the 401 is newer evidence and does clear the mark.
    await harness.switcher.onResponse({ ...late, response: new Response("rate limited", { status: 429 }) });
    expect(stateOfC9()).toBe("eligible");
  });

  test("a 429 arriving after a 401 does not join the usage read started before it", async () => {
    const gate = Promise.withResolvers<void>();
    let gated = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
      onReadUsage: async (accountID) => {
        if (gated && accountID === "c9") await gate.promise;
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const [early, rejected, late] = [await sentWith(harness), await sentWith(harness), await sentWith(harness)];
    harness.reads.length = 0;
    gated = true;

    const earlyDone = harness.switcher.onResponse({ ...early, response: new Response("", { status: 429 }) });
    await waitFor(() => harness.reads.length === 1);
    await harness.switcher.onResponse({ ...rejected, response: new Response("", { status: 401 }) });
    const lateDone = harness.switcher.onResponse({ ...late, response: new Response("", { status: 429 }) });
    await waitFor(() => harness.reads.length === 2);

    expect(harness.reads).toEqual(["c9", "c9"]);
    gate.resolve();
    await Promise.all([earlyDone, lateDone]);
  });

  test("returns a final 200 retry intact when accounts shrink while the retry is in flight", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 3 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      respond: async (request) => {
        if (keyOf(request.headers) === KEY_C95) {
          harness.setUsage("c95", exhaustedMonthly(T0 + 5 * DAY));
          return new Response("still limited", { status: 429 });
        }
        harness.removeAccount("c9");
        harness.removeAccount("c95");
        await harness.switcher.refresh();
        return new Response("final-ok-body", { status: 200 });
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(await responseInput.response.text()).toBe("final-ok-body");
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95, KEY_C99]);
  });

  test("skips an unresolvable candidate in onResponse without activating or notifying for it", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 3 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", exhaustedMonthly(T0 + 20 * DAY));
    harness.setUnresolvable("c95", true);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C99]);
    expect(harness.stored()).toBe("c99");
    expect(harness.saved).toEqual(["c99"]);
    expect(harness.activated).toEqual(["c99"]);
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "cooper9 monthly limit" }]);
    const text = await harness.switcher.status();
    expect(text).toContain("cooper95 - invalid key");
    expect(text).toContain("cooper99 (current) - eligible");
  });

  test("onResponse blames an unavailable current account instead of the limited in-flight account", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 3 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    await harness.switcher.status("cooper95");
    expect(harness.stored()).toBe("c95");
    harness.notifications.length = 0;
    harness.setResolveThrowsFor("c95", true);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));

    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C99]);
    expect(harness.stored()).toBe("c99");
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "cooper95 key unavailable" }]);
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c95")?.state).toBe("eligible");
  });

  test("a 401 without prior onRequest invalidates current and retries, while a 429 for an unowned host key leaves accounts untouched", async () => {
    const unauthorized = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 3 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await unauthorized.switcher.init();
    await unauthorized.switcher.refresh();

    const unauthorizedInput = {
      model: provider,
      request: jsonRequest(),
      response: new Response("unauthorized", { status: 401 }),
    };
    await unauthorized.switcher.onResponse(unauthorizedInput);

    expect(unauthorizedInput.response.status).toBe(200);
    expect(unauthorized.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(unauthorized.stored()).toBe("c95");
    expect(unauthorized.activated).toEqual(["c95"]);
    expect(unauthorized.notifications).toEqual([{ label: "cooper95", reason: "cooper9 invalid key" }]);
    expect(unauthorized.switcher.listAccounts().find(({ id }) => id === "c9")?.state).toBe("invalid key");

    const unowned = createHarness({
      accounts: [accounts[1]!],
      stored: "c95",
      usage: { c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await unowned.switcher.init();
    await unowned.switcher.refresh();
    const hostRequest = new Request("https://opencode.ai/zen/go/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer fake-key-unlisted-000000" },
      body: "{}",
    });
    const hostInput = { model: provider, request: hostRequest };
    unowned.setResolveThrowsFor("c95", true);
    await unowned.switcher.onRequest(hostInput);
    expect(hostInput.request).toBe(hostRequest);
    unowned.setResolveThrowsFor("c95", false);

    const limitedInput = { ...hostInput, response: new Response("rate limited", { status: 429 }) };
    await unowned.switcher.onResponse(limitedInput);

    expect(limitedInput.response.status).toBe(200);
    expect(unowned.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(unowned.stored()).toBe("c95");
    expect(unowned.activated).toEqual([]);
    expect(unowned.notifications).toEqual([]);
    expect(unowned.switcher.listAccounts()).toEqual([{ id: "c95", label: "cooper95", state: "eligible" }]);
  });

  test("a response without prior onRequest does not retry the failed account when fallbackCooldownMs is 0", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usageThrows: true,
      options: { fallbackCooldownMs: 0 },
    });
    await harness.switcher.init();

    const input = {
      model: provider,
      request: jsonRequest(),
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(input);

    expect(input.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
  });

  test("a transient credential-store error during 429 handling cools down the failed account without marking it invalid", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setResolveThrowsFor("c9", true);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "120" } }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 cooling down" }]);

    harness.setResolveThrowsFor("c9", false);
    const text = await harness.switcher.status();
    expect(text).toContain(`cooper9 - cooling down until ${new Date(T0 + 2 * MINUTE).toISOString()}`);
    expect(text).not.toContain("invalid key");
    expect(text).toContain("cooper95 (current) - eligible");
  });

  test("a rejected activation still sends the retried request", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      activateFails: true,
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    harness.setUsage("c9", exhaustedMonthly(T0 + 3 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual([]);
  });

  test("does not touch a successful response", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    const ok = new Response("ok", { status: 200 });
    const responseInput = { model: provider, request: requestInput.request, response: ok };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response).toBe(ok);
  });

  test("cancels the first response body after failover succeeds, and leaves it intact when it stands", async () => {
    const tracked = (status: number) => {
      let cancelled = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("rate limited"));
        },
        cancel() {
          cancelled++;
        },
      });
      return { response: new Response(stream, { status }), cancelled: () => cancelled };
    };

    const switched = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await switched.switcher.init();
    await switched.switcher.refresh();
    const firstSent = await sentWith(switched);
    switched.setUsage("c9", exhaustedMonthly(T0 + DAY));
    const firstFail = tracked(429);
    const switchedInput = { model: provider, request: firstSent.request, response: firstFail.response };
    await switched.switcher.onResponse(switchedInput);
    await Promise.resolve();

    expect(switchedInput.response.status).toBe(200);
    expect(switchedInput.response).not.toBe(firstFail.response);
    expect(firstFail.cancelled()).toBe(1);

    const retryFail = tracked(429);
    const exhausted = createHarness({
      accounts,
      stored: "c9",
      usageThrows: true,
      respond: () => retryFail.response,
    });
    await exhausted.switcher.init();
    const secondSent = await sentWith(exhausted);
    const standing = tracked(429);
    const exhaustedInput = { model: provider, request: secondSent.request, response: standing.response };
    await exhausted.switcher.onResponse(exhaustedInput);
    await Promise.resolve();

    expect(exhaustedInput.response).toBe(standing.response);
    expect(standing.cancelled()).toBe(0);
    expect(retryFail.cancelled()).toBe(1);
    void standing.response.body?.cancel();
  });

  test("cancels the cloned request template body on a 200 OK response", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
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
    const original = new Request("https://opencode.ai/zen/go/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer opencode-managed" },
      body: stream,
    });
    const requestInput = { model: provider, request: original };
    await harness.switcher.onRequest(requestInput);

    // Cancel both the caller's original request and the outgoing sent request; the underlying
    // stream stays open until the switcher's cloned template branch is also cancelled.
    void original.body?.cancel();
    void requestInput.request.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cancelled).toBe(0);

    await harness.switcher.onResponse({
      model: provider,
      request: requestInput.request,
      response: new Response("ok", { status: 200 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cancelled).toBe(1);
  });

  test("three-account failover chain skips earlier failures and succeeds on the third account", async () => {
    let attempts = 0;
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(30, T0 + 10 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
        c99: headroom(40, T0 + DAY),
      },
      respond: () => {
        attempts += 1;
        if (attempts === 1) {
          harness.setUsage("c99", exhaustedMonthly(T0 + DAY));
          return new Response("limited again", { status: 429 });
        }
        return new Response("third time ok", { status: 200 });
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    harness.setUsage("c9", exhaustedMonthly(T0 + 10 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(await responseInput.response.text()).toBe("third time ok");
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C99, KEY_C95]);
    expect(harness.sent.map((entry) => entry.key)).not.toContain(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c99", "c95"]);
    expect(harness.notifications).toEqual([
      { label: "cooper99", reason: "cooper9 monthly limit" },
      { label: "cooper95", reason: "cooper99 monthly limit" },
    ]);
  });

  test("retries a bodyless GET request on the next account", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const getRequest = new Request("https://opencode.ai/zen/go/v1/models", {
      method: "GET",
      headers: { authorization: "Bearer opencode-managed" },
    });
    const requestInput = { model: provider, request: getRequest };
    await harness.switcher.onRequest(requestInput);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);
    expect(requestInput.request.body).toBeNull();

    harness.setUsage("c9", exhaustedMonthly(T0 + 2 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.method).toBe("GET");
    expect(harness.sent[0]?.body).toBe("");
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(harness.sent[0]?.key).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
  });

  test("a request whose body is already disturbed leaves the 429 untouched while still switching current", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const disturbed = jsonRequest();
    await disturbed.text();
    const limited = new Response("rate limited", { status: 429 });
    const responseInput = { model: provider, request: disturbed, response: limited };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response).toBe(limited);
    expect(harness.sent).toHaveLength(0);
    expect(harness.stored()).toBe("c95");
    expect(harness.stored()).not.toBe("c9");
    expect(harness.activated).toEqual(["c95"]);
  });

  test("onRetry handles mixed-block accounts: declines only when every account is confirmed out", async () => {
    const decide = async (harness: ReturnType<typeof createHarness>, status?: number) => {
      const input: RetryInput = { error: { status }, attempt: 1, decision: { retry: true, delay: 1_000 } };
      await harness.switcher.onRetry(input);
      return input.decision;
    };
    const declined = { retry: false } as const;
    const untouched = { retry: true, delay: 1_000 } as const;

    const exhaustedAndCooling = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: { type: "unavailable" }, c95: exhaustedMonthly(T0 + 2 * DAY) },
    });
    await exhaustedAndCooling.switcher.init();
    await exhaustedAndCooling.switcher.refresh();
    const req = await sentWith(exhaustedAndCooling);
    await exhaustedAndCooling.switcher.onResponse({
      model: provider,
      request: req.request,
      response: new Response("rate limited", { status: 429 }),
    });
    expect(await decide(exhaustedAndCooling, 429)).toEqual(untouched);
    expect(await decide(exhaustedAndCooling, 402)).toEqual(untouched);

    const disabledAndUnknown = createHarness({
      accounts: [{ ...accounts[0]!, disabled: true }, accounts[1]!],
      usage: { c95: { type: "unavailable" } },
    });
    await disabledAndUnknown.switcher.init();
    await disabledAndUnknown.switcher.refresh();
    expect(await decide(disabledAndUnknown, 429)).toEqual(untouched);

    const none = createHarness({ accounts: [] });
    await none.switcher.init();
    expect(await decide(none, 429)).toEqual(untouched);

    const allConfirmedOut = createHarness({
      accounts: [allAccounts[0]!, allAccounts[1]!, { ...allAccounts[2]!, disabled: true }],
      usage: { c9: exhaustedMonthly(T0 + DAY), c95: { type: "invalid-key" } },
    });
    await allConfirmedOut.switcher.init();
    await allConfirmedOut.switcher.refresh();
    expect(await decide(allConfirmedOut, 429)).toEqual(declined);
    expect(await decide(allConfirmedOut, 402)).toEqual(declined);
    expect(await decide(allConfirmedOut, 401)).toEqual(untouched);
    expect(await decide(allConfirmedOut, undefined)).toEqual(untouched);
  });
});

describe("the current account and explicit selection", () => {
  test("the current account survives a restart", async () => {
    const first = createHarness({ accounts: allAccounts, stored: "c9" });
    await first.switcher.init();
    await first.switcher.status("cooper99");
    expect(first.stored()).toBe("c99");
    await first.switcher.stop();

    const second = createHarness({ accounts: allAccounts, stored: first.stored() });
    await second.switcher.init();
    expect(await second.switcher.status()).toContain("current: cooper99 - restored from storage");
  });

  test("selecting an eligible account switches, persists, activates, and notifies", async () => {
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: headroom(40, T0 + 10 * DAY), c95: headroom(10, T0 + 20 * DAY) },
    });
    await harness.switcher.init();

    const text = await harness.switcher.status("cooper9");

    expect(text).toContain("current: cooper9 - explicitly selected");
    expect(text).toContain("last switch: cooper95 → cooper9, explicitly selected");
    expect(harness.stored()).toBe("c9");
    expect(harness.activated).toEqual(["c9"]);
    expect(harness.notifications).toEqual([{ label: "cooper9", reason: "explicitly selected" }]);
  });

  test("selecting an unknown-usage account is allowed and matches case-insensitively", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
    await harness.switcher.init();

    const text = await harness.switcher.status("COOPER95");

    expect(text).toContain("current: cooper95 - explicitly selected");
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);
  });

  test("selecting the current account changes nothing", async () => {
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: headroom(40, T0 + 10 * DAY), c95: headroom(10, T0 + 20 * DAY) },
    });
    await harness.switcher.init();

    const text = await harness.switcher.status("CoOpEr95");

    expect(text).toContain("current: cooper95");
    expect(harness.stored()).toBe("c95");
    expect(harness.saved).toEqual([]);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
  });

  test("selecting an exhausted account is refused with the window and its reset", async () => {
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
    });
    await harness.switcher.init();

    const text = await harness.switcher.status("cooper9");
    const firstLine = text.split("\n")[0] ?? "";

    expect(firstLine).toContain('Refused: "cooper9" is exhausted: monthly until ');
    expect(firstLine).toContain(day(T0 + 4 * DAY));
    expect(text).toContain("current: cooper95");
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
  });

  test("selecting a disabled or invalid account is refused", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: KEY_C9, disabled: true },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      stored: "c95",
      usage: { c95: headroom(20, T0 + 10 * DAY) },
    });
    await harness.switcher.init();

    expect((await harness.switcher.status("cooper9")).split("\n")[0]).toContain(
      'Refused: "cooper9" is disabled',
    );

    harness.setUsage("c95", { type: "invalid-key" });
    await harness.switcher.refresh();
    expect((await harness.switcher.status("cooper95")).split("\n")[0]).toContain(
      'Refused: "cooper95" has an invalid key',
    );
    expect(harness.stored()).toBe("c95");
  });

  test("an unknown label is refused with the connected labels", async () => {
    const harness = createHarness({ accounts, stored: "c9" });
    await harness.switcher.init();

    const text = await harness.switcher.status("nope");
    const firstLine = text.split("\n")[0] ?? "";

    expect(firstLine).toContain('Refused: no connected account is labelled "nope"');
    expect(firstLine).toContain("Connected accounts: cooper9, cooper95");
    expect(harness.stored()).toBe("c9");
  });

  test("duplicate labels are refused as ambiguous", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: KEY_C9 },
        { id: "c91", label: "cooper9", key: "fake-key-cooper9-second" },
      ],
      stored: "c9",
    });
    await harness.switcher.init();

    const text = await harness.switcher.status("Cooper9");

    expect(text.split("\n")[0]).toContain("Refused: 2 connected accounts are labelled \"Cooper9\"");
    expect(harness.stored()).toBe("c9");
    expect(harness.activated).toEqual([]);
  });
});

describe("status text", () => {
  test("names the product and version, then the current account, the last switch, and each account", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c95",
      usage: {
        c9: exhaustedMonthly(T0 + 4 * DAY),
        c95: headroom(85, T0 + 23 * DAY),
        c99: { type: "invalid-key" },
      },
    });
    await harness.switcher.init();

    const text = await harness.switcher.status();

    expect(text.split("\n")[0]).toBe("Go Switch 1.0.0");
    expect(text).toContain("OpenCode Go accounts (3 connected)");
    expect(text).toContain("current: cooper95 - restored from storage");
    expect(text).toContain("last switch: none");
    expect(text).toContain(`cooper9 - exhausted: monthly until ${day(T0 + 4 * DAY)} (in 4d)`);
    expect(text).toContain("cooper95 (current) - eligible");
    expect(text).toContain("monthly 85%");
    expect(text).toContain(`monthly resets ${day(T0 + 23 * DAY)} (in 23d)`);
    expect(text).toContain("cooper99 - invalid key");
    expect(text).toContain("5h unknown · weekly unknown · monthly unknown");
    expect(text).toContain("monthly reset unknown");
  });

  test("the current line shows the blocking state once a poll finds the current account exhausted", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    await sentWith(harness);
    expect(await harness.switcher.status()).toContain("current: cooper9 - sticky: still has headroom");

    harness.setUsage("c9", exhaustedMonthly(T0 + 4 * DAY));
    await harness.switcher.refresh();

    const text = await harness.switcher.status();
    expect(text).toContain(`current: cooper9 - exhausted: monthly until ${day(T0 + 4 * DAY)}`);
    expect(text).not.toContain("still has headroom");
  });

  test("keeps the last switch and its cause after several sticky requests", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(85, T0 + 23 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    await sentWith(harness);
    await sentWith(harness);
    await sentWith(harness);

    const text = await harness.switcher.status();
    expect(text).toContain("current: cooper95 - sticky: still has headroom");
    expect(text).toContain("last switch: cooper9 → cooper95, cooper9 monthly limit");
    expect(text).toContain("(just now)");
    harness.setNow(T0 + 3 * 60 * MINUTE);
    expect(await harness.switcher.status()).toContain("(3h ago)");
  });

  test("polls a newly added account immediately on status from 0 or 1 fresh account", async () => {
    const empty = createHarness({ accounts: [], options: { pollIntervalMs: 5 * MINUTE } });
    await empty.switcher.init();
    await empty.switcher.refresh();
    empty.addAccount({ id: "c9", label: "cooper9", key: KEY_C9 });
    empty.setUsage("c9", headroom(35, T0 + 5 * DAY));

    const fromZero = await empty.switcher.status();
    expect(fromZero).toContain("cooper9 - eligible");
    expect(fromZero).toContain("monthly 35%");
    expect(fromZero).not.toContain("usage unknown");

    const oneFresh = createHarness({
      accounts: [accounts[0]!],
      usage: { c9: headroom(12, T0 + 5 * DAY) },
      options: { pollIntervalMs: 5 * MINUTE },
    });
    await oneFresh.switcher.init();
    await oneFresh.switcher.refresh();
    oneFresh.addAccount({ id: "c95", label: "cooper95", key: KEY_C95 });
    oneFresh.setUsage("c95", headroom(64, T0 + 10 * DAY));

    const fromOne = await oneFresh.switcher.status();
    expect(fromOne).toContain("cooper95 - eligible");
    expect(fromOne).toContain("monthly 64%");
    expect(fromOne).not.toContain("usage unknown");
  });

  test("retries immediately on status after an unavailable startup poll recovers", async () => {
    const harness = createHarness({
      accounts: [accounts[0]!],
      usage: { c9: { type: "unavailable" } },
      options: { pollIntervalMs: 5 * MINUTE },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    expect(await harness.switcher.status()).toContain("cooper9 - usage unknown");

    harness.setNow(T0 + 5_000);
    harness.setUsage("c9", headroom(25, T0 + 10 * DAY));
    const text = await harness.switcher.status();
    expect(text).toContain("cooper9 - eligible");
    expect(text).toContain("monthly 25%");
    expect(text).not.toContain("usage unknown");
  });

  test("refreshes on status after a backward clock jump, elapsed reset, or fixed invalid key", async () => {
    const clockJump = createHarness({
      accounts: [accounts[0]!],
      usage: { c9: headroom(10, T0 + 10 * DAY) },
      options: { pollIntervalMs: 5 * MINUTE },
    });
    await clockJump.switcher.init();
    await clockJump.switcher.refresh();
    clockJump.setNow(T0 - 5_000);
    clockJump.setUsage("c9", headroom(77, T0 + 10 * DAY));
    expect(await clockJump.switcher.status()).toContain("monthly 77%");

    const resetElapsed = createHarness({
      accounts: [accounts[0]!],
      usage: { c9: { type: "usage", usage: usage({ rolling: win(100, T0 + 10_000) }) } },
      options: { pollIntervalMs: 5 * MINUTE },
    });
    await resetElapsed.switcher.init();
    await resetElapsed.switcher.refresh();
    resetElapsed.reads.length = 0;

    resetElapsed.setNow(T0 + 5_000);
    expect(await resetElapsed.switcher.status()).toContain("cooper9 - exhausted: 5h");
    expect(resetElapsed.reads).toEqual([]);

    resetElapsed.setNow(T0 + 10_000);
    resetElapsed.setUsage("c9", headroom(15, T0 + 10 * DAY));
    const afterReset = await resetElapsed.switcher.status();
    expect(afterReset).toContain("cooper9 - eligible");
    expect(afterReset).toContain("monthly 15%");
    expect(resetElapsed.reads).toEqual(["c9"]);

    const recoveredKey = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: { type: "invalid-key" }, c95: headroom(20, T0 + 10 * DAY) },
      options: { pollIntervalMs: 5 * MINUTE },
    });
    await recoveredKey.switcher.init();
    await recoveredKey.switcher.refresh();
    expect(await recoveredKey.switcher.status()).toContain("cooper9 - invalid key");

    recoveredKey.setNow(T0 + 5_000);
    recoveredKey.setUsage("c9", headroom(30, T0 + 10 * DAY));
    const afterFix = await recoveredKey.switcher.status();
    expect(afterFix).toContain("cooper9 - eligible");
    expect(afterFix).toContain("monthly 30%");
    expect(afterFix).not.toContain("invalid key");
  });

  test("disabled accounts do not trigger a staleness refresh on status", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: KEY_C9, disabled: true },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      usage: { c9: { type: "unavailable" }, c95: headroom(20, T0 + 10 * DAY) },
      options: { pollIntervalMs: 5 * MINUTE },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.reads.length = 0;

    harness.setNow(T0 + 5_000);
    const text = await harness.switcher.status();
    expect(text).toContain("cooper9 - disabled");
    expect(text).toContain("cooper95 - eligible");
    expect(harness.reads).toEqual([]);
  });

  test("an empty account list produces a helpful status", async () => {
    const harness = createHarness({ accounts: [] });
    await harness.switcher.init();

    const text = await harness.switcher.status();
    expect(text.split("\n")[0]).toBe("Go Switch 1.0.0");
    expect(text).toContain("0 connected");
    expect(text).toContain("No OpenCode Go keys are connected");
  });

  test("sanitizes multiline, tab, and ANSI escape sequences in account labels", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "\x1b[31mcooper\x1b[0m\n\t9\r", key: KEY_C9 },
        { id: "c95", label: "\x1b[32m\n\t\x1b[0m", key: KEY_C95 },
      ],
      usage: { c9: headroom(10, T0 + 2 * DAY), c95: headroom(10, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await sentWith(harness);

    const text = await harness.switcher.status();
    expect(text).toContain("current: cooper 9 - ");
    expect(text).toContain("cooper 9 (current) - eligible");
    expect(text).toContain("c95 - eligible");
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\t");
    expect(harness.notifications).toEqual([{ label: "cooper 9", reason: "startup: earliest monthly reset" }]);
  });

  test("falls back to a safe label when both account label and id sanitize to empty", async () => {
    const dirtyID = "\x1b[31m\x07\n\t\x1b[0m";
    const dirtyLabel = "\x1b[32m \x00\x1b[0m";
    const harness = createHarness({
      accounts: [
        { id: dirtyID, label: dirtyLabel, key: KEY_C9 },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      usage: { [dirtyID]: headroom(10, T0 + 2 * DAY), c95: headroom(10, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await sentWith(harness);

    const text = await harness.switcher.status();
    expect(text).toContain("current: account - startup: earliest monthly reset");
    expect(text).toContain("account (current) - eligible");
    expect(text).not.toContain("\x1b");
    expect(text.replace(/\n/g, "")).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(harness.notifications).toEqual([{ label: "account", reason: "startup: earliest monthly reset" }]);
  });
});

describe("hook safety", () => {
  test("a credential store that fails to answer does not mark the key invalid", async () => {
    const harness = createHarness({ accounts, stored: "c9", resolveThrows: true });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(input);

    expect(keyOf(input.request.headers)).toBe("opencode-managed");
    expect(await harness.switcher.status()).not.toContain("invalid key");
  });

  test("a hook resolves even when a dependency throws", async () => {
    const notifyFails = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      notifyThrows: true,
    });
    await notifyFails.switcher.init();
    await notifyFails.switcher.refresh();
    const switched = { model: provider, request: jsonRequest() };
    await notifyFails.switcher.onRequest(switched);
    expect(keyOf(switched.request.headers)).toBe(KEY_C95);

    const fetchFails = createHarness({ accounts, stored: "c9", usageThrows: true, fetchThrows: true });
    await fetchFails.switcher.init();
    const requestInput = await sentWith(fetchFails);
    const limited = new Response("rate limited", { status: 429 });
    const responseInput = { model: provider, request: requestInput.request, response: limited };
    await fetchFails.switcher.onResponse(responseInput);
    expect(fetchFails.activated).toEqual(["c95"]);
    expect(responseInput.response).toBe(limited);
  });

  test("loadAccounts failure in boot() and pollOnce() resolves safely without crashing", async () => {
    const bootFails = createHarness({ accounts, loadAccountsThrows: true });
    await bootFails.switcher.init();
    expect(await bootFails.switcher.status()).toContain("0 connected");

    const req = jsonRequest();
    const input = { model: provider, request: req };
    await bootFails.switcher.onRequest(input);
    expect(input.request).toBe(req);

    const pollFails = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await pollFails.switcher.init();
    await pollFails.switcher.refresh();

    pollFails.setLoadAccountsThrows(true);
    await pollFails.switcher.refresh();

    const next = await sentWith(pollFails);
    expect(keyOf(next.request.headers)).toBe(KEY_C9);
    expect(keyOf(next.request.headers)).not.toBe(KEY_C95);
    expect(await pollFails.switcher.status()).toContain("OpenCode Go accounts (2 connected)");
  });
});

describe("polling and startup reliability", () => {
  test("a slow poll started before a 429 does not overwrite fresh exhaustion", async () => {
    const pollStarted = Promise.withResolvers<void>();
    const releaseSlowPoll = Promise.withResolvers<void>();
    let slowNextC9 = false;
    const staleHeadroom = headroom(20, T0 + 10 * DAY);

    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: staleHeadroom, c95: headroom(30, T0 + 20 * DAY) },
      options: { usageTimeoutMs: 2_000 },
      readUsage: async (accountID, fallback) => {
        if (accountID === "c9" && slowNextC9) {
          slowNextC9 = false;
          pollStarted.resolve();
          await releaseSlowPoll.promise;
          return staleHeadroom;
        }
        return fallback();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    slowNextC9 = true;
    const slowRefresh = harness.switcher.refresh();
    await pollStarted.promise;

    harness.setNow(T0 + 5_000);
    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    harness.setUsage("c9", exhaustedMonthly(T0 + 4 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);
    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);

    releaseSlowPoll.resolve();
    await slowRefresh;

    const text = await harness.switcher.status();
    expect(text).toContain(`cooper9 - exhausted: monthly until ${day(T0 + 4 * DAY)}`);
    expect(text).toContain("cooper95 (current) - eligible");
    expect((await harness.switcher.status("cooper9")).split("\n")[0]).toContain('Refused: "cooper9" is exhausted');
    const next = await sentWith(harness);
    expect(keyOf(next.request.headers)).toBe(KEY_C95);
    expect(keyOf(next.request.headers)).not.toBe(KEY_C9);
  });

  test("a slow poll started before a 401 does not clear invalidKey, while a later poll can recover", async () => {
    const pollStarted = Promise.withResolvers<void>();
    const releaseSlowPoll = Promise.withResolvers<void>();
    let slowNextC9 = false;
    const staleHeadroom = headroom(20, T0 + 10 * DAY);

    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: staleHeadroom, c95: headroom(30, T0 + 20 * DAY) },
      options: { usageTimeoutMs: 2_000 },
      readUsage: async (accountID, fallback) => {
        if (accountID === "c9" && slowNextC9) {
          slowNextC9 = false;
          pollStarted.resolve();
          await releaseSlowPoll.promise;
          return staleHeadroom;
        }
        return fallback();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    slowNextC9 = true;
    const slowRefresh = harness.switcher.refresh();
    await pollStarted.promise;

    harness.setUsage("c9", { type: "invalid-key" });
    const requestInput = await sentWith(harness);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("unauthorized", { status: 401 }),
    };
    await harness.switcher.onResponse(responseInput);
    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);

    releaseSlowPoll.resolve();
    await slowRefresh;

    const afterStale = await harness.switcher.status();
    expect(afterStale).toContain("cooper9 - invalid key");
    expect(afterStale).toContain("cooper95 (current) - eligible");
    expect((await harness.switcher.status("cooper9")).split("\n")[0]).toContain(
      'Refused: "cooper9" has an invalid key',
    );
    const next = await sentWith(harness);
    expect(keyOf(next.request.headers)).toBe(KEY_C95);
    expect(keyOf(next.request.headers)).not.toBe(KEY_C9);

    harness.setUsage("c9", staleHeadroom);
    await harness.switcher.refresh();
    expect(await harness.switcher.status()).toContain("cooper9 - eligible");
  });

  test("a transient loadAccounts failure in boot retries on the next init and restores stored", async () => {
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: headroom(10, T0 + DAY), c95: headroom(40, T0 + 10 * DAY) },
      loadAccountsThrows: true,
    });

    await harness.switcher.init();
    harness.setLoadAccountsThrows(false);

    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.saved).toEqual([]);
    expect(harness.notifications).toEqual([]);
    expect(await harness.switcher.status()).toContain("current: cooper95 - sticky: still has headroom");
  });

  test("healthy startup loads accounts once instead of duplicating loadAccounts in startupPoll", async () => {
    const harness = createHarness({
      accounts,
      usage: { c9: headroom(20, T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
    });

    await harness.switcher.init();
    await harness.switcher.refresh();

    expect(harness.loadCount()).toBe(1);
    expect(harness.reads).toEqual(["c9", "c95"]);
  });

  test("out-of-order loadAccounts snapshots do not drop a newly added account", async () => {
    const staleLoadStarted = Promise.withResolvers<void>();
    const releaseStaleLoad = Promise.withResolvers<void>();
    let delayNextLoad = false;

    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: exhaustedMonthly(T0 + 5 * DAY) },
      options: { usageTimeoutMs: 2_000 },
      loadAccounts: async (fallback) => {
        if (delayNextLoad) {
          delayNextLoad = false;
          const snapshot = fallback();
          staleLoadStarted.resolve();
          await releaseStaleLoad.promise;
          return snapshot;
        }
        return fallback();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    delayNextLoad = true;
    const olderRefresh = harness.switcher.refresh();
    await staleLoadStarted.promise;

    harness.addAccount({ id: "c99", label: "cooper99", key: KEY_C99 });
    harness.setUsage("c99", headroom(10, T0 + DAY));
    const during = await harness.switcher.status();
    expect(during).toContain("OpenCode Go accounts (3 connected)");
    expect(during).toContain("cooper99");

    releaseStaleLoad.resolve();
    await olderRefresh;

    const after = await harness.switcher.status();
    expect(after).toContain("OpenCode Go accounts (3 connected)");
    expect(after).toContain("cooper99");
    const request = await sentWith(harness);
    expect(keyOf(request.request.headers)).toBe(KEY_C99);
    expect(keyOf(request.request.headers)).not.toBe(KEY_C9);
    expect(keyOf(request.request.headers)).not.toBe(KEY_C95);
    expect(harness.stored()).toBe("c99");
  });

  test("duplicate account IDs from loadAccounts are deduplicated", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: KEY_C9 },
        { id: "c9", label: "cooper9", key: KEY_C9 },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      usage: { c9: headroom(15, T0 + 3 * DAY), c95: headroom(50, T0 + 10 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const text = await harness.switcher.status();
    expect(text).toContain("OpenCode Go accounts (2 connected)");
    expect(harness.reads.filter((id) => id === "c9")).toHaveLength(1);
    expect(harness.reads.filter((id) => id === "c95")).toHaveLength(1);

    const selected = await harness.switcher.status("cooper9");
    expect(selected).not.toContain("Refused:");
    expect(selected).toContain("current: cooper9 - explicitly selected");
    expect(harness.stored()).toBe("c9");
  });

  test("a stalled resolveKey in pollOnce settles within usageTimeoutMs and lets the next refresh succeed", async () => {
    let stallFirstC9 = true;
    const harness = createHarness({
      accounts,
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 30 },
      resolveKey: async (accountID, fallback) => {
        if (accountID === "c9" && stallFirstC9) {
          stallFirstC9 = false;
          return await new Promise(() => undefined);
        }
        return fallback();
      },
    });
    await harness.switcher.init();

    const started = Date.now();
    await harness.switcher.refresh();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(200);
    expect(await harness.switcher.status()).not.toContain("invalid key");

    await harness.switcher.refresh();
    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
  }, 10_000);

  test("a stalled loadAccounts in pollOnce settles within usageTimeoutMs and lets the next refresh succeed", async () => {
    let stallNextLoad = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 30 },
      loadAccounts: async (fallback) => {
        if (stallNextLoad) {
          stallNextLoad = false;
          return await new Promise(() => undefined);
        }
        return fallback();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    stallNextLoad = true;
    const started = Date.now();
    await harness.switcher.refresh();
    expect(Date.now() - started).toBeLessThan(200);

    harness.setUsage("c9", exhaustedMonthly(T0 + 4 * DAY));
    await harness.switcher.refresh();
    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
  }, 10_000);

  const never = (): Promise<never> => new Promise(() => undefined);

  test("a stalled first account load releases the request, and the next request restores the stored account", async () => {
    let stalled = true;
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: headroom(10, T0 + DAY), c95: headroom(40, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 30 },
      loadAccounts: async (fallback) => (stalled ? await never() : fallback()),
    });

    const first = await sentWith(harness);
    expect(keyOf(first.request.headers)).toBe("opencode-managed");
    expect(await harness.switcher.status()).toContain("(0 connected)");

    stalled = false;
    const second = await sentWith(harness);
    expect(keyOf(second.request.headers)).toBe(KEY_C95);
    expect(harness.saved).toEqual([]);
  }, 2_000);

  test("a hanging loadAccounts at startup waits only once per usageTimeoutMs and retries cleanly on recovery", async () => {
    let stalled = true;
    const harness = createHarness({
      accounts,
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      usageDelayMs: { c9: 15, c95: 15 },
      options: { usageTimeoutMs: 80, pollIntervalMs: 0 },
      loadAccounts: async (fallback) => (stalled ? await never() : fallback()),
    });

    const started = Date.now();
    const first = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(harness.loadCount()).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(380);
    expect(keyOf(first.request.headers)).toBe("opencode-managed");

    stalled = false;
    const second = await sentWith(harness);
    expect(keyOf(second.request.headers)).toBe(KEY_C95);
    expect(keyOf(second.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "startup: earliest monthly reset" }]);
  }, 2_000);

  test("status waits one usageTimeoutMs for a hanging initial account load and calls loadAccounts once", async () => {
    const harness = createHarness({
      accounts,
      options: { usageTimeoutMs: 80, pollIntervalMs: 0 },
      loadAccounts: async () => await new Promise(() => undefined),
    });

    const started = Date.now();
    const text = await harness.switcher.status();
    const elapsed = Date.now() - started;

    expect(harness.loadCount()).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(380);
    expect(text).toContain("0 connected");
  }, 2_000);

  test("status joining an in-flight start() boot does not issue a second hanging account load", async () => {
    const harness = createHarness({
      accounts,
      options: { usageTimeoutMs: 80, pollIntervalMs: 0 },
      loadAccounts: async () => await never(),
    });

    const starting = harness.switcher.start();
    const started = Date.now();
    const text = await harness.switcher.status();
    const elapsed = Date.now() - started;

    expect(harness.loadCount()).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(380);
    expect(text).toContain("0 connected");
    await starting;
    await harness.switcher.stop();
  }, 2_000);

  test("start() plus a concurrent onRequest during a hanging loadAccounts issues only one loadAccounts call", async () => {
    const harness = createHarness({
      accounts,
      options: { usageTimeoutMs: 80, pollIntervalMs: 0 },
      loadAccounts: never,
    });

    const started = Date.now();
    const starting = harness.switcher.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const request = sentWith(harness);
    const [, first] = await Promise.all([starting, request]);
    const elapsed = Date.now() - started;

    expect(harness.loadCount()).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(380);
    expect(keyOf(first.request.headers)).toBe("opencode-managed");
    await harness.switcher.stop();
  }, 2_000);

  test.each([false, true])(
    "an account list that fails once at startup still switches the first request (start() first: %p)",
    async (startFirst) => {
      let loads = 0;
      const harness = createHarness({
        accounts,
        stored: "c95",
        usage: { c9: headroom(10, T0 + DAY), c95: headroom(40, T0 + 10 * DAY) },
        options: { pollIntervalMs: 0 },
        loadAccounts: async (fallback) => {
          if (++loads === 1) throw new Error("account store unavailable");
          return fallback();
        },
      });

      const starting = startFirst ? harness.switcher.start() : undefined;
      const first = await sentWith(harness);
      await starting;

      expect(keyOf(first.request.headers)).toBe(KEY_C95);
      expect(keyOf(first.request.headers)).not.toBe(KEY_C9);
      expect(harness.loadCount()).toBe(2);
      expect(harness.saved).toEqual([]);
      await harness.switcher.stop();
    },
    2_000,
  );

  test("an account list that fails and then hangs holds the first request for one usageTimeoutMs in total", async () => {
    let loads = 0;
    const harness = createHarness({
      accounts,
      options: { usageTimeoutMs: 300, pollIntervalMs: 0 },
      loadAccounts: async () => {
        if (++loads > 1) return await never();
        await new Promise((resolve) => setTimeout(resolve, 180));
        throw new Error("account store unavailable");
      },
    });

    const started = Date.now();
    const first = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(harness.loadCount()).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(440);
    expect(keyOf(first.request.headers)).toBe("opencode-managed");
    await harness.switcher.stop();
  }, 2_000);

  test("a host that recovers after a stalled boot keeps the stored account instead of choosing a new one", async () => {
    let loads = 0;
    const harness = createHarness({
      accounts,
      stored: "c95",
      usage: { c9: headroom(10, T0 + DAY), c95: headroom(40, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 30 },
      loadAccounts: async (fallback) => (++loads === 1 ? await never() : fallback()),
    });

    await harness.switcher.init();
    await harness.switcher.refresh();
    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.saved).toEqual([]);
  }, 2_000);

  test("a stalled read of the stored account does not hold up the request", async () => {
    const harness = createHarness({
      accounts,
      loadCurrent: never,
      usage: { c9: headroom(10, T0 + DAY), c95: headroom(40, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 30 },
    });

    expect(keyOf((await sentWith(harness)).request.headers)).toBe(KEY_C9);
  }, 2_000);

  test.each(["loadAccounts", "loadCurrent"] as const)("stop() settles at once while %s is stalled", async (name) => {
    const harness = createHarness({ accounts, [name]: never, options: { usageTimeoutMs: 60_000 } });
    const starting = harness.switcher.start();
    await new Promise((resolve) => setTimeout(resolve, 5));

    await harness.switcher.stop();
    await starting;
    expect(harness.activated).toEqual([]);
  }, 1_000);

  test("aborting a request releases it while startup is stalled", async () => {
    const harness = createHarness({ accounts, loadAccounts: never, options: { usageTimeoutMs: 60_000 } });
    const controller = new AbortController();
    const pending = harness.switcher.onRequest({
      model: provider,
      request: jsonRequest("authorization", controller.signal),
    });
    controller.abort();
    await pending;
    await harness.switcher.stop();
  }, 1_000);

  test("a stalled key lookup on the current account moves on without marking its key invalid", async () => {
    let stalled = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 30 },
      resolveKey: async (accountID, fallback) => (stalled && accountID === "c9" ? await never() : fallback()),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    stalled = true;
    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 key unavailable" }]);
    expect(harness.switcher.listAccounts().map(({ state }) => state)).toEqual(["eligible", "eligible"]);
  }, 2_000);

  test("many stalled key lookups settle within a shared budget instead of stacking per account", async () => {
    const timeoutMs = 40;
    const count = 20;
    const manyAccounts = Array.from({ length: count }, (_, index) => ({
      id: `c${index + 1}`,
      label: `acct${String(index + 1).padStart(2, "0")}`,
      key: `fake-key-acct-${index + 1}-012345`,
    }));
    const harness = createHarness({
      accounts: manyAccounts,
      stored: manyAccounts[0]!.id,
      options: { usageTimeoutMs: timeoutMs, pollIntervalMs: 0 },
      resolveKey: async () => await new Promise(() => undefined),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const started = Date.now();
    const input = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(keyOf(input.request.headers)).toBe("opencode-managed");
    expect(elapsed).toBeLessThan((count / 2) * timeoutMs);
  }, 10_000);

  test("after the key lookup budget runs out a ready later candidate is still chosen", async () => {
    const timeoutMs = 50;
    const stalledAccounts = [
      { id: "c1", label: "acct1", key: "fake-key-acct-1-012345" },
      { id: "c2", label: "acct2", key: "fake-key-acct-2-012345" },
      { id: "c3", label: "acct3", key: "fake-key-acct-3-012345" },
      { id: "c4", label: "acct4", key: "fake-key-acct-4-012345" },
      { id: "c5", label: "acct5", key: "fake-key-acct-5-012345" },
    ];
    const harness = createHarness({
      accounts: stalledAccounts,
      stored: "c1",
      usage: Object.fromEntries(stalledAccounts.map((entry) => [entry.id, headroom(20, T0 + 10 * DAY)])),
      options: { usageTimeoutMs: timeoutMs, pollIntervalMs: 0 },
      resolveKey: async (accountID, fallback) =>
        accountID === "c5" ? fallback() : await new Promise(() => undefined),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const started = Date.now();
    const input = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(keyOf(input.request.headers)).toBe("fake-key-acct-5-012345");
    expect(elapsed).toBeLessThan(stalledAccounts.length * timeoutMs);
  }, 10_000);

  test("a parallel key probe leaves unchosen healthy accounts available for a later 401 retry", async () => {
    const probeAccounts = [
      { id: "c9", label: "cooper9", key: "fake-key-cooper9-9f8e7d" },
      { id: "c95", label: "cooper95", key: "fake-key-cooper95-1a2b3c" },
      { id: "c98", label: "cooper98", key: "fake-key-cooper98-2b3c4d" },
      { id: "c99", label: "cooper99", key: "fake-key-cooper99-4d5e6f" },
    ];
    const harness = createHarness({
      accounts: probeAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 4 * DAY),
        c95: headroom(20, T0 + 10 * DAY),
        c98: headroom(20, T0 + 10 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 30, pollIntervalMs: 0 },
      resolveKey: async (accountID, fallback) => (accountID === "c95" ? await never() : fallback()),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe("fake-key-cooper98-2b3c4d");

    const rejected = { ...input, response: new Response("unauthorized", { status: 401 }) };
    await harness.switcher.onResponse(rejected);

    expect(rejected.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual(["fake-key-cooper99-4d5e6f"]);
    expect(harness.stored()).toBe("c99");
  }, 2_000);

  test("after a stalled first key lookup remaining candidates get one parallel bounded probe", async () => {
    const timeoutMs = 50;
    const count = 20;
    const manyAccounts = Array.from({ length: count }, (_, index) => ({
      id: `c${index + 1}`,
      label: `acct${String(index + 1).padStart(2, "0")}`,
      key: `fake-key-acct-${index + 1}-012345`,
    }));
    const delayed = manyAccounts[count - 1]!;
    const harness = createHarness({
      accounts: manyAccounts,
      stored: manyAccounts[0]!.id,
      usage: {
        [manyAccounts[0]!.id]: exhaustedMonthly(T0 + 4 * DAY),
        ...Object.fromEntries(manyAccounts.slice(1).map((entry) => [entry.id, headroom(20, T0 + 10 * DAY)])),
      },
      options: { usageTimeoutMs: timeoutMs, pollIntervalMs: 0 },
      resolveKey: async (accountID, fallback) => {
        if (accountID === delayed.id) {
          await new Promise((resolve) => setTimeout(resolve, 12));
          return fallback();
        }
        if (accountID === manyAccounts[0]!.id) return fallback();
        return await never();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const started = Date.now();
    const input = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(keyOf(input.request.headers)).toBe(delayed.key);
    expect(elapsed).toBeLessThan(8 * timeoutMs);
  }, 10_000);

  test("a stalled key lookup inside a switch does not block later switches", async () => {
    let stalled = false;
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 2 * DAY),
        c95: headroom(20, T0 + 3 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 30 },
      resolveKey: async (accountID, fallback) => (stalled && accountID === "c95" ? await never() : fallback()),
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.setUsage("c9", exhaustedMonthly(T0 + 2 * DAY));
    await harness.switcher.refresh();

    stalled = true;
    expect(keyOf((await sentWith(harness)).request.headers)).toBe(KEY_C99);
    expect(harness.activated).toEqual(["c99"]);

    stalled = false;
    expect(await harness.switcher.status("cooper95")).toContain("current: cooper95 - explicitly selected");
    expect(keyOf((await sentWith(harness)).request.headers)).toBe(KEY_C95);
  }, 2_000);

  test("aborting a request during a stalled key lookup releases it and tries no other account", async () => {
    let stalled = false;
    const looked: string[] = [];
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { usageTimeoutMs: 60_000 },
      resolveKey: async (accountID, fallback) => {
        if (!stalled) return fallback();
        looked.push(accountID);
        return await never();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    stalled = true;
    const controller = new AbortController();
    const input = { model: provider, request: jsonRequest("authorization", controller.signal) };
    const pending = harness.switcher.onRequest(input);
    await waitFor(() => looked.length > 0);
    controller.abort();
    await pending;

    expect(looked).toEqual(["c9"]);
    expect(keyOf(input.request.headers)).toBe("opencode-managed");
    expect(harness.activated).toEqual([]);

    stalled = false;
    expect(keyOf((await sentWith(harness)).request.headers)).toBe(KEY_C95);
  }, 1_000);

  test("a second onRequest after a stalled startupPoll returns immediately without waiting again", async () => {
    const harness = createHarness({
      accounts,
      usageStalls: ["c9", "c95"],
      options: { usageTimeoutMs: 200, pollIntervalMs: 0 },
      onReadUsage: (accountID) => {
        harness.setUnresolvable(accountID, true);
      },
    });

    const firstStart = Date.now();
    const first = await sentWith(harness);
    const firstElapsed = Date.now() - firstStart;
    expect(firstElapsed).toBeGreaterThanOrEqual(150);
    expect(keyOf(first.request.headers)).toBe("opencode-managed");
    const readsAfterFirst = harness.reads.length;

    const secondStart = Date.now();
    const second = await sentWith(harness);
    const secondElapsed = Date.now() - secondStart;
    expect(secondElapsed).toBeLessThan(150);
    expect(harness.reads.length).toBe(readsAfterFirst);
    expect(keyOf(second.request.headers)).toBe("opencode-managed");
    await harness.switcher.stop();
  }, 10_000);

  test("disabled accounts are skipped during polling and never chosen", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: KEY_C9, disabled: true },
        { id: "c95", label: "cooper95", key: KEY_C95 },
      ],
      usage: { c9: headroom(5, T0 + DAY), c95: headroom(50, T0 + 10 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    expect(harness.reads).toEqual(["c95"]);

    const text = await harness.switcher.status();
    expect(text).toContain("cooper9 - disabled");
    expect(harness.reads).toEqual(["c95"]);

    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(keyOf(input.request.headers)).not.toBe(KEY_C9);
    expect(harness.stored()).toBe("c95");
  });
});

describe("switch serialization and bounded side effects", () => {
  test("delayed saveCurrent/activate in onResponse serializes against status('cooper99') without leaving c95 persisted", async () => {
    const c95SaveStarted = Promise.withResolvers<void>();
    const releaseC95Save = Promise.withResolvers<void>();
    const releaseC95Activate = Promise.withResolvers<void>();
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 2 * DAY),
        c95: headroom(20, T0 + 3 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 1_000 },
      onSaveCurrent: async (accountID) => {
        if (accountID === "c95") {
          c95SaveStarted.resolve();
          await releaseC95Save.promise;
        }
      },
      onActivate: async (accountID) => {
        if (accountID === "c95") {
          await releaseC95Activate.promise;
        }
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(requestInput);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    harness.setUsage("c9", exhaustedMonthly(T0 + 2 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    const responsePromise = harness.switcher.onResponse(responseInput);
    await c95SaveStarted.promise;

    const selectPromise = harness.switcher.status("cooper99");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(harness.saved).toEqual([]);
    expect(harness.activated).toEqual([]);

    releaseC95Save.resolve();
    releaseC95Activate.resolve();
    const [, selectText] = await Promise.all([responsePromise, selectPromise]);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c99");
    expect(harness.stored()).not.toBe("c95");
    expect(harness.saved).toEqual(["c95", "c99"]);
    expect(harness.activated).toEqual(["c95", "c99"]);
    expect(harness.notifications).toEqual([
      { label: "cooper95", reason: "cooper9 monthly limit" },
      { label: "cooper99", reason: "explicitly selected" },
    ]);
    expect(selectText).toContain("current: cooper99 - explicitly selected");
    expect(selectText).toContain("cooper99 (current)");
    expect(selectText).not.toContain("cooper95 (current)");
  });

  test("a save that lands after a newer one is followed by the current choice", async () => {
    const releaseC95 = Promise.withResolvers<void>();
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      options: { usageTimeoutMs: 20, pollIntervalMs: 0 },
      onSaveCurrent: async (accountID) => {
        if (accountID === "c95") await releaseC95.promise;
      },
    });
    await harness.switcher.init();
    await harness.switcher.status("cooper95");
    expect(await harness.switcher.status("cooper99")).toContain("current: cooper99");
    expect(harness.saved).toEqual(["c99"]);

    releaseC95.resolve();
    await waitFor(() => harness.saved.length === 3);

    expect(harness.saved).toEqual(["c99", "c95", "c99"]);
    expect(harness.stored()).toBe("c99");
  });

  test("status('cooper99') holding the lock makes a racing onResponse reuse cooper99 instead of persisting cooper95", async () => {
    const c99SaveStarted = Promise.withResolvers<void>();
    const releaseC99Save = Promise.withResolvers<void>();
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 2 * DAY),
        c95: headroom(20, T0 + 3 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 1_000 },
      onSaveCurrent: async (accountID) => {
        if (accountID === "c99") {
          c99SaveStarted.resolve();
          await releaseC99Save.promise;
        }
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(requestInput);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    const selectPromise = harness.switcher.status("cooper99");
    await c99SaveStarted.promise;

    harness.setUsage("c9", exhaustedMonthly(T0 + 2 * DAY));
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    const responsePromise = harness.switcher.onResponse(responseInput);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(harness.saved).toEqual([]);

    releaseC99Save.resolve();
    const [selectText] = await Promise.all([selectPromise, responsePromise]);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C99]);
    expect(harness.stored()).toBe("c99");
    expect(harness.saved).toEqual(["c99"]);
    expect(harness.activated).toEqual(["c99"]);
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "explicitly selected" }]);
    expect(selectText).toContain("cooper99 (current)");
    expect(selectText).not.toContain("cooper95 (current)");
  });

  test("two blocked onRequests racing with delayed saveCurrent/activate switch once, while a sticky onRequest stays lock-free", async () => {
    const c95SaveStarted = Promise.withResolvers<void>();
    const releaseC95Save = Promise.withResolvers<void>();
    const releaseC95Activate = Promise.withResolvers<void>();
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 2 * DAY),
        c95: headroom(20, T0 + 3 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 1_000 },
      onSaveCurrent: async (accountID) => {
        if (accountID === "c95") {
          c95SaveStarted.resolve();
          await releaseC95Save.promise;
        }
      },
      onActivate: async (accountID) => {
        if (accountID === "c95") {
          await releaseC95Activate.promise;
        }
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = { model: provider, request: jsonRequest() };
    const second = { model: provider, request: jsonRequest() };
    const firstPromise = harness.switcher.onRequest(first);
    const secondPromise = harness.switcher.onRequest(second);
    await c95SaveStarted.promise;

    const sticky = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(sticky);
    expect(keyOf(sticky.request.headers)).toBe(KEY_C95);
    expect(harness.saved).toEqual([]);

    releaseC95Save.resolve();
    releaseC95Activate.resolve();
    await Promise.all([firstPromise, secondPromise]);

    expect(keyOf(first.request.headers)).toBe(KEY_C95);
    expect(keyOf(second.request.headers)).toBe(KEY_C95);
    expect(harness.stored()).toBe("c95");
    expect(harness.stored()).not.toBe("c9");
    expect(harness.stored()).not.toBe("c99");
    expect(harness.saved).toEqual(["c95"]);
    expect(harness.activated).toEqual(["c95"]);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 monthly limit" }]);
    const statusText = await harness.switcher.status();
    expect(statusText).toContain("cooper95 (current)");
    expect(statusText).not.toContain("cooper9 (current)");
    expect(statusText).not.toContain("cooper99 (current)");
  });

  test("a never-settling activate or notify completes within usageTimeoutMs without wedging later switches", async () => {
    const hangingActivate = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 2 * DAY),
        c95: headroom(20, T0 + 3 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 25 },
      onActivate: (accountID) => (accountID === "c95" ? new Promise<void>(() => undefined) : undefined),
    });
    await hangingActivate.switcher.init();
    await hangingActivate.switcher.refresh();

    const req = { model: provider, request: jsonRequest() };
    const startedReq = Date.now();
    await hangingActivate.switcher.onRequest(req);
    const reqElapsed = Date.now() - startedReq;

    expect(reqElapsed).toBeGreaterThanOrEqual(20);
    expect(reqElapsed).toBeLessThan(250);
    expect(keyOf(req.request.headers)).toBe(KEY_C95);
    expect(hangingActivate.stored()).toBe("c95");
    expect(hangingActivate.notifications).toEqual([{ label: "cooper95", reason: "cooper9 monthly limit" }]);

    const afterSelect = await hangingActivate.switcher.status("cooper99");
    expect(hangingActivate.stored()).toBe("c99");
    expect(hangingActivate.activated).toEqual(["c99"]);
    expect(afterSelect).toContain("cooper99 (current)");
    expect(afterSelect).not.toContain("cooper95 (current)");

    const hangingNotify = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 2 * DAY),
        c95: headroom(20, T0 + 3 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 25 },
      onNotify: (event) => (event.label === "cooper95" ? new Promise<void>(() => undefined) : undefined),
    });
    await hangingNotify.switcher.init();
    await hangingNotify.switcher.refresh();

    const firstReq = { model: provider, request: jsonRequest() };
    await hangingNotify.switcher.onRequest(firstReq);
    hangingNotify.setUsage("c9", exhaustedMonthly(T0 + 2 * DAY));
    const firstResp = {
      model: provider,
      request: firstReq.request,
      response: new Response("rate limited", { status: 429 }),
    };
    const startedResp = Date.now();
    await hangingNotify.switcher.onResponse(firstResp);
    const respElapsed = Date.now() - startedResp;

    expect(respElapsed).toBeGreaterThanOrEqual(20);
    expect(respElapsed).toBeLessThan(250);
    expect(firstResp.response.status).toBe(200);
    expect(hangingNotify.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(hangingNotify.stored()).toBe("c95");
    expect(hangingNotify.activated).toEqual(["c95"]);

    const secondReq = { model: provider, request: jsonRequest() };
    await hangingNotify.switcher.onRequest(secondReq);
    expect(keyOf(secondReq.request.headers)).toBe(KEY_C95);
    hangingNotify.setUsage("c95", exhaustedMonthly(T0 + 3 * DAY));
    const secondResp = {
      model: provider,
      request: secondReq.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await hangingNotify.switcher.onResponse(secondResp);

    expect(secondResp.response.status).toBe(200);
    expect(hangingNotify.sent.map((entry) => entry.key)).toEqual([KEY_C95, KEY_C99]);
    expect(hangingNotify.stored()).toBe("c99");
    expect(hangingNotify.activated).toEqual(["c95", "c99"]);
    expect(hangingNotify.notifications).toEqual([{ label: "cooper99", reason: "cooper95 monthly limit" }]);
  }, 10_000);

  test("a switch whose persist, activate, and notify all hang settles within one usageTimeoutMs", async () => {
    const timeoutMs = 100;
    const never = (): Promise<void> => new Promise(() => undefined);
    let invoked = 0;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { usageTimeoutMs: timeoutMs, pollIntervalMs: 0 },
      onSaveCurrent: () => {
        invoked += 1;
        return never();
      },
      onActivate: () => {
        invoked += 1;
        return never();
      },
      onNotify: () => {
        invoked += 1;
        return never();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const started = Date.now();
    const input = await sentWith(harness);
    const elapsed = Date.now() - started;

    expect(keyOf(input.request.headers)).toBe(KEY_C95);
    expect(invoked).toBe(3);
    expect(elapsed).toBeGreaterThanOrEqual(timeoutMs / 2);
    expect(elapsed).toBeLessThan(timeoutMs * 2);
  }, 10_000);

  test("a slow save of the previous account does not starve its activation of the shared timeout", async () => {
    const timeoutMs = 40;
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + DAY),
        c95: headroom(20, T0 + 10 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: timeoutMs, pollIntervalMs: 0 },
      onSaveCurrent: async (accountID) => {
        if (accountID === "c95") await new Promise((resolve) => setTimeout(resolve, 60));
      },
      onActivate: async (accountID) => {
        if (accountID === "c95") await new Promise((resolve) => setTimeout(resolve, 25));
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);

    const rejected = { ...input, response: new Response("unauthorized", { status: 401 }) };
    await harness.switcher.onResponse(rejected);
    await waitFor(() => harness.saved.length >= 3);
    await waitFor(() => harness.activated.includes("c95"));

    expect(rejected.response.status).toBe(200);
    expect(harness.activated).toEqual(["c95", "c99"]);
    expect(harness.activated.at(-1)).toBe("c99");
  }, 2_000);

  test("an activation that finishes after a newer switch re-activates the current account", async () => {
    const timeoutMs = 50;
    const releaseC95Activation = Promise.withResolvers<void>();
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + DAY),
        c95: headroom(20, T0 + 10 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: timeoutMs, pollIntervalMs: 0 },
      onActivate: async (accountID) => {
        if (accountID === "c95") await releaseC95Activation.promise;
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = await sentWith(harness);
    expect(keyOf(input.request.headers)).toBe(KEY_C95);

    const rejected = { ...input, response: new Response("unauthorized", { status: 401 }) };
    await harness.switcher.onResponse(rejected);
    expect(rejected.response.status).toBe(200);
    expect(harness.activated).toEqual(["c99"]);

    releaseC95Activation.resolve();
    await waitFor(() => harness.activated.length >= 3);

    expect(harness.activated).toEqual(["c99", "c95", "c99"]);
    expect(harness.activated.at(-1)).toBe("c99");
  }, 2_000);

  test("a short cooldown that expires while waiting on serialize() still reports the captured cause", async () => {
    const c9SaveStarted = Promise.withResolvers<void>();
    const releaseC9Save = Promise.withResolvers<void>();
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c99",
      usageThrows: true,
      options: { fallbackCooldownMs: 1_000, usageTimeoutMs: 1_000 },
      onSaveCurrent: async (accountID) => {
        if (accountID === "c9") {
          c9SaveStarted.resolve();
          await releaseC9Save.promise;
        }
      },
    });
    await harness.switcher.init();

    const selectPromise = harness.switcher.status("cooper9");
    await c9SaveStarted.promise;

    const req = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(req);
    expect(keyOf(req.request.headers)).toBe(KEY_C9);

    const resp = {
      model: provider,
      request: req.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }),
    };
    const responsePromise = harness.switcher.onResponse(resp);
    await new Promise((resolve) => setTimeout(resolve, 10));

    harness.setNow(T0 + 2_000);
    releaseC9Save.resolve();
    await Promise.all([selectPromise, responsePromise]);

    expect(resp.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(harness.stored()).not.toBe("c9");
    expect(harness.stored()).not.toBe("c99");
    expect(harness.notifications).toEqual([
      { label: "cooper9", reason: "explicitly selected" },
      { label: "cooper95", reason: "cooper9 cooling down" },
    ]);
    const statusText = await harness.switcher.status();
    expect(statusText).toContain("last switch: cooper9 → cooper95, cooper9 cooling down");
    expect(statusText).not.toContain("cooper9 usage unknown");
    expect(statusText).not.toContain("cooper9 has headroom");
  });
});

describe("key rotation", () => {
  const HEX_SHA256 = /\b[0-9a-f]{64}\b/i;

  function expectNoRotationSecrets(
    harness: ReturnType<typeof createHarness>,
    status: string,
    keys: readonly string[],
  ): void {
    const surfaces = [status, JSON.stringify(harness.notifications), String(harness.stored() ?? "")];
    expectNoSecrets(keys, ...surfaces);
    for (const surface of surfaces) expect(surface).not.toMatch(HEX_SHA256);
  }

  test("rotating a key on an exhausted account clears prior state and makes it selectable over unrotated blocked accounts", async () => {
    const rotatedKey = "fake-key-cooper95-rotated-778899";
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 4 * DAY),
        c95: exhaustedMonthly(T0 + 5 * DAY),
        c99: exhaustedMonthly(T0 + 6 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    harness.setKey("c95", rotatedKey);
    harness.setUsage("c95", headroom(5, T0 + 15 * DAY));

    const req = await sentWith(harness);
    expect(keyOf(req.request.headers)).toBe(rotatedKey);
    expect(harness.stored()).toBe("c95");
    expect(harness.activated).toEqual(["c95"]);

    const text = await harness.switcher.status();
    expect(text).toContain("cooper95 (current) - eligible");
    expect(text).toContain("monthly 5%");
    expect(text).toContain("cooper99 - exhausted: monthly");
    expect((await harness.switcher.status("cooper99")).split("\n")[0]).toContain(
      'Refused: "cooper99" is exhausted',
    );
    expectNoRotationSecrets(harness, text, [KEY_C9, KEY_C95, KEY_C99, rotatedKey]);
  });

  test("rotating a key on an invalid account immediately clears invalidKey so explicit selection succeeds", async () => {
    const rotatedKey = "fake-key-cooper95-rotated-aabbcc";
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 4 * DAY),
        c95: { type: "invalid-key" },
        c99: { type: "invalid-key" },
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    expect((await harness.switcher.status("cooper95")).split("\n")[0]).toContain(
      'Refused: "cooper95" has an invalid key',
    );

    harness.setKey("c95", rotatedKey);
    harness.setUsage("c95", { type: "unavailable" });

    const selected = await harness.switcher.status("cooper95");
    expect(selected).toContain("current: cooper95 - explicitly selected");
    expect(selected).toContain("cooper95 (current) - usage unknown");
    expect(selected).toContain("cooper99 - invalid key");
    expect((await harness.switcher.status("cooper99")).split("\n")[0]).toContain(
      'Refused: "cooper99" has an invalid key',
    );

    const req = await sentWith(harness);
    expect(keyOf(req.request.headers)).toBe(rotatedKey);
    expectNoRotationSecrets(harness, selected, [KEY_C9, KEY_C95, KEY_C99, rotatedKey]);
  });

  test("rotating a key on a cooling-down account clears cooldownUntil so onResponse retries on it instead of an unrotated account", async () => {
    const rotatedKey = "fake-key-cooper95-rotated-ddeeff";
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c95",
      usageThrows: true,
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const first = await sentWith(harness);
    expect(keyOf(first.request.headers)).toBe(KEY_C95);
    await harness.switcher.onResponse({
      model: provider,
      request: first.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
    });
    expect(harness.stored()).toBe("c9");

    await harness.switcher.status("cooper99");
    const onC99 = await sentWith(harness);
    expect(keyOf(onC99.request.headers)).toBe(KEY_C99);
    await harness.switcher.onResponse({
      model: provider,
      request: onC99.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
    });
    expect(harness.stored()).toBe("c9");
    expect(await harness.switcher.status()).toContain("cooper95 - cooling down");
    expect(await harness.switcher.status()).toContain("cooper99 - cooling down");

    harness.setKey("c95", rotatedKey);
    const onC9 = await sentWith(harness);
    expect(keyOf(onC9.request.headers)).toBe(KEY_C9);
    const retryInput = {
      model: provider,
      request: onC9.request,
      response: new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
    };
    await harness.switcher.onResponse(retryInput);

    expect(retryInput.response.status).toBe(200);
    expect(harness.sent.at(-1)?.key).toBe(rotatedKey);
    expect(harness.stored()).toBe("c95");

    const text = await harness.switcher.status();
    expect(text).toContain("cooper95 (current) - usage unknown");
    expect(text).toContain("cooper99 - cooling down");
    expectNoRotationSecrets(harness, text, [KEY_C9, KEY_C95, KEY_C99, rotatedKey]);
  });

  test("re-enabling the current account with a rotated key reports its usage as unknown", async () => {
    const harness = createHarness({
      accounts: [accounts[0]!],
      stored: "c9",
      usage: { c9: headroom(10, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.setDisabled("c9", true);
    await harness.switcher.refresh();

    harness.setDisabled("c9", false);
    harness.setKey("c9", "fake-key-cooper9-rotated-445566");
    harness.setUsage("c9", { type: "unavailable" });
    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe("fake-key-cooper9-rotated-445566");
    expect(await harness.switcher.status()).toContain("current: cooper9 - sticky: usage unknown");
  });

  async function sentThenRotated(rotatedKey: string) {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const old = await sentWith(harness);
    harness.setKey("c9", rotatedKey);
    harness.setUsage("c9", { type: "unavailable" });
    const stateOfC9 = () => harness.switcher.listAccounts().find(({ id }) => id === "c9")?.state;
    return { harness, old, stateOfC9 };
  }

  test("a late 401 for the old key does not mark the rotated key invalid", async () => {
    const { harness, old, stateOfC9 } = await sentThenRotated("fake-key-cooper9-rotated-100001");
    await sentWith(harness);

    const answered = { ...old, response: new Response("unauthorized", { status: 401 }) };
    await harness.switcher.onResponse(answered);

    expect(answered.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(stateOfC9()).toBe("usage unknown");
  });

  test("a late 429 for the old key does not cool down the rotated key", async () => {
    const { harness, old, stateOfC9 } = await sentThenRotated("fake-key-cooper9-rotated-100002");

    await harness.switcher.onResponse({ ...old, response: new Response("rate limited", { status: 429 }) });

    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(stateOfC9()).toBe("usage unknown");
  });

  test("a limit whose keyFor fails after the request key rotated switches with cause limit without cooling down", async () => {
    const rotatedKey = "fake-key-cooper9-rotated-abcdef";
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 2 * DAY),
        c95: headroom(20, T0 + 5 * DAY),
      },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const requestInput = await sentWith(harness);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    harness.setKey("c9", rotatedKey);
    await harness.switcher.refresh();
    harness.setResolveThrowsFor("c9", true);

    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.stored()).toBe("c95");
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "limit" }]);
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c9")?.state).toBe("eligible");
  });

  test("a key rotated during a limit's usage read is not judged by that read", async () => {
    const gate = Promise.withResolvers<void>();
    let gated = false;
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 4 * DAY), c95: headroom(20, T0 + 10 * DAY) },
      options: { pollIntervalMs: 0 },
      readUsage: async (accountID, fallback) => {
        if (!gated || accountID !== "c9") return fallback();
        await gate.promise;
        return { type: "invalid-key" };
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const old = await sentWith(harness);
    harness.reads.length = 0;
    gated = true;

    const done = harness.switcher.onResponse({ ...old, response: new Response("rate limited", { status: 429 }) });
    await waitFor(() => harness.reads.includes("c9"));
    harness.setKey("c9", "fake-key-cooper9-rotated-100003");
    await sentWith(harness);
    gate.resolve();
    await done;

    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C95]);
    expect(harness.switcher.listAccounts().find(({ id }) => id === "c9")?.state).toBe("usage unknown");
  });

  test("a key rotated between recovery resolves keeps the current account active without self-switching", async () => {
    const rotatedKey = "fake-key-cooper9-rotated-778899";
    let requestPhase = false;
    let requestResolves = 0;
    const harness = createHarness({
      accounts: [{ id: "c9", label: "cooper9", key: KEY_C9 }],
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY) },
      options: { pollIntervalMs: 0 },
      resolveKey: async (accountID, fallback) => {
        if (accountID !== "c9") return fallback();
        if (requestPhase) {
          requestResolves += 1;
          if (requestResolves >= 2) return { key: rotatedKey };
        }
        return { key: KEY_C9 };
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    requestPhase = true;
    const input = await sentWith(harness);

    expect(keyOf(input.request.headers)).toBe(rotatedKey);
    expect(harness.stored()).toBe("c9");
    expect(harness.saved).toEqual([]);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    const text = await harness.switcher.status();
    expect(text).toContain("current: cooper9 - sticky: usage unknown");
    expect(text).toContain("last switch: none");
  });

  test("onResponse picks a ready account without waiting on an unrelated hanging key lookup", async () => {
    let stallUnrelated = false;
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usage: {
        c9: headroom(20, T0 + 3 * DAY),
        c95: exhaustedMonthly(T0 + 5 * DAY),
        c99: headroom(20, T0 + 10 * DAY),
      },
      options: { usageTimeoutMs: 500, pollIntervalMs: 0 },
      resolveKey: async (accountID, fallback) => {
        if (accountID === "c95" && stallUnrelated) return await new Promise(() => undefined);
        return fallback();
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const first = await sentWith(harness);
    expect(keyOf(first.request.headers)).toBe(KEY_C9);

    stallUnrelated = true;
    const responseInput = {
      model: provider,
      request: first.request,
      response: new Response("unauthorized", { status: 401 }),
    };
    const started = Date.now();
    await harness.switcher.onResponse(responseInput);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(350);
    expect(responseInput.response.status).toBe(200);
    expect(harness.sent.map((entry) => entry.key)).toEqual([KEY_C99]);
    expect(harness.stored()).toBe("c99");
  });

  test("a key replaced since the last poll keeps OpenCode's own retry", async () => {
    const harness = createHarness({
      accounts,
      usage: { c9: exhaustedMonthly(T0 + 4 * DAY), c95: exhaustedMonthly(T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.setKey("c95", "fake-key-cooper95-rotated-100004");

    const input: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 10 } };
    await harness.switcher.onRetry(input);

    expect(input.decision).toEqual({ retry: true, delay: 10 });
  });

  test("rotating the current blocked account's own key keeps it active on the next request instead of switching away", async () => {
    const rotatedKey = "fake-key-cooper9-rotated-112233";
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: {
        c9: exhaustedMonthly(T0 + 4 * DAY),
        c95: headroom(20, T0 + 10 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    harness.setKey("c9", rotatedKey);
    const req = await sentWith(harness);

    expect(keyOf(req.request.headers)).toBe(rotatedKey);
    expect(harness.stored()).toBe("c9");
    expect(harness.activated).toEqual([]);
  });
});

describe("lifecycle and cancellation", () => {
  test("stop() called immediately after start() prevents startup and periodic polls", async () => {
    const harness = createHarness({
      accounts,
      loadAccountsDelayMs: 20,
      options: { pollIntervalMs: 10 },
    });
    const starting = harness.switcher.start();
    await harness.switcher.stop();
    await starting;

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(harness.reads).toEqual([]);
  });

  test("stop() aborts in-flight usage polls and prevents post-stop polls", async () => {
    const harness = createHarness({
      accounts,
      usageStalls: ["c9", "c95"],
      options: { pollIntervalMs: 10 },
    });
    await harness.switcher.start();
    await waitFor(() => harness.readSignals.length >= 2, 1_000);
    expect(harness.readSignals).toHaveLength(2);
    expect(harness.readSignals.every((entry) => entry.signal?.aborted === false)).toBe(true);

    await harness.switcher.stop();
    expect(harness.readSignals.every((entry) => entry.signal?.aborted === true)).toBe(true);

    const afterStop = harness.reads.length;
    await harness.switcher.refresh();
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(harness.reads.length).toBe(afterStop);
  });

  test("aborting input.request.signal during startup wait returns promptly with no switch or toast", async () => {
    const harness = createHarness({
      accounts,
      usageStalls: ["c9", "c95"],
      options: { usageTimeoutMs: 5_000 },
    });
    await harness.switcher.init();

    const controller = new AbortController();
    const request = jsonRequest("authorization", controller.signal);
    const input = { model: provider, request };
    const timer = setTimeout(() => controller.abort(), 5);
    const started = Date.now();
    await harness.switcher.onRequest(input);
    const elapsed = Date.now() - started;
    clearTimeout(timer);

    expect(elapsed).toBeLessThan(300);
    expect(input.request).toBe(request);
    expect(harness.stored()).toBeUndefined();
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    await harness.switcher.stop();
  });

  test("aborting input.request.signal during noteLimit aborts the usage read and skips switch/retry", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { limitUsageBudgetMs: 5_000, pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.reads.length = 0;
    harness.readSignals.length = 0;
    harness.setStall("c9", true);

    const controller = new AbortController();
    const requestInput = { model: provider, request: jsonRequest("authorization", controller.signal) };
    await harness.switcher.onRequest(requestInput);
    expect(keyOf(requestInput.request.headers)).toBe(KEY_C9);

    const limited = new Response("rate limited", { status: 429 });
    const responseInput = { model: provider, request: requestInput.request, response: limited };
    const timer = setTimeout(() => controller.abort(), 5);
    const started = Date.now();
    await harness.switcher.onResponse(responseInput);
    const elapsed = Date.now() - started;
    clearTimeout(timer);

    expect(elapsed).toBeLessThan(300);
    expect(harness.readSignals).toHaveLength(1);
    expect(harness.readSignals[0]?.signal?.aborted).toBe(true);
    expect(responseInput.response).toBe(limited);
    expect(harness.sent).toEqual([]);
    expect(harness.activated).toEqual([]);
    expect(harness.notifications).toEqual([]);
    expect(harness.stored()).toBe("c9");
  });

  test("createSwitchingFetch rejects with abort during startup wait and during noteLimit", async () => {
    const startupHarness = createHarness({
      accounts,
      usageStalls: ["c9", "c95"],
      options: { usageTimeoutMs: 5_000 },
    });
    await startupHarness.switcher.init();

    let startupBaseCalls = 0;
    const startupFetch = createSwitchingFetch(startupHarness.switcher, provider.providerID, async () => {
      startupBaseCalls += 1;
      return new Response("ok", { status: 200 });
    });

    const startupController = new AbortController();
    const startupTimer = setTimeout(() => startupController.abort(new DOMException("cancelled", "AbortError")), 5);
    const startupStarted = Date.now();
    await expect(
      startupFetch("https://opencode.ai/zen/go/v1/messages", {
        method: "POST",
        body: "{}",
        signal: startupController.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    const startupElapsed = Date.now() - startupStarted;
    clearTimeout(startupTimer);

    expect(startupElapsed).toBeLessThan(300);
    expect(startupBaseCalls).toBe(0);
    expect(startupHarness.stored()).toBeUndefined();
    expect(startupHarness.notifications).toEqual([]);
    await startupHarness.switcher.stop();

    const limitHarness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { limitUsageBudgetMs: 5_000, pollIntervalMs: 0 },
    });
    await limitHarness.switcher.init();
    await limitHarness.switcher.refresh();
    limitHarness.setStall("c9", true);

    const sentKeys: Array<string | null> = [];
    const limitFetch = createSwitchingFetch(limitHarness.switcher, provider.providerID, async (request) => {
      sentKeys.push(keyOf(request.headers));
      return new Response("rate limited", { status: 429 });
    });

    const limitController = new AbortController();
    const limitTimer = setTimeout(() => limitController.abort(new DOMException("cancelled", "AbortError")), 5);
    const limitStarted = Date.now();
    await expect(
      limitFetch("https://opencode.ai/zen/go/v1/messages", {
        method: "POST",
        body: "{}",
        signal: limitController.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    const limitElapsed = Date.now() - limitStarted;
    clearTimeout(limitTimer);

    expect(limitElapsed).toBeLessThan(300);
    expect(sentKeys).toEqual([KEY_C9]);
    expect(limitHarness.stored()).toBe("c9");
    expect(limitHarness.activated).toEqual([]);
    expect(limitHarness.notifications).toEqual([]);
  });
});

describe("key redaction", () => {
  const SENTINEL_ALPHA = "sentinel-secret-key-alpha-999";
  const SENTINEL_BETA = "sentinel-secret-key-beta-888";
  const SENTINELS = [SENTINEL_ALPHA, SENTINEL_BETA];
  const sentinelAccounts = [
    { id: "c9", label: "cooper9", key: SENTINEL_ALPHA },
    { id: "c95", label: "cooper95", key: SENTINEL_BETA },
  ];

  test("sentinel keys injected into thrown dependency errors never leak into status, notifications, or stored state", async () => {
    const resolveFails = createHarness({
      accounts: sentinelAccounts,
      stored: "c9",
      resolveThrows: `resolve failed for ${SENTINEL_ALPHA} and ${SENTINEL_BETA}`,
    });
    await resolveFails.switcher.init();
    await resolveFails.switcher.refresh();
    await sentWith(resolveFails);
    expectNoSecrets(
      SENTINELS,
      await resolveFails.switcher.status(),
      resolveFails.notifications,
      resolveFails.saved,
      resolveFails.activated,
      resolveFails.stored() ?? "",
    );

    const switchDepsFail = createHarness({
      accounts: sentinelAccounts,
      stored: "c9",
      usageThrows: `usage exploded for ${SENTINEL_ALPHA}`,
      activateFails: `activate exploded for ${SENTINEL_BETA}`,
      saveCurrentThrows: `saveCurrent exploded for ${SENTINEL_BETA}`,
      notifyThrows: `notify exploded for ${SENTINEL_BETA}`,
      fetchThrows: `fetch exploded for ${SENTINEL_ALPHA} -> ${SENTINEL_BETA}`,
    });
    await switchDepsFail.switcher.init();
    const requestInput = await sentWith(switchDepsFail);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await switchDepsFail.switcher.onResponse(responseInput);
    await switchDepsFail.switcher.onRetry({
      error: { status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 500 },
    });

    const status = await switchDepsFail.switcher.status();
    expect(status).toContain("cooper95");
    expectNoSecrets(
      SENTINELS,
      status,
      switchDepsFail.notifications,
      switchDepsFail.saved,
      switchDepsFail.activated,
      switchDepsFail.stored() ?? "",
    );
  });

  test("refusal strings never contain sentinel keys across every refusal reason", async () => {
    const harness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: SENTINEL_ALPHA },
        { id: "c95", label: "cooper95", key: SENTINEL_BETA },
        { id: "c99", label: "cooper99", key: "sentinel-secret-key-gamma-777", disabled: true },
      ],
      stored: "c95",
      usage: {
        c9: exhaustedMonthly(T0 + 4 * DAY),
        c95: headroom(20, T0 + 10 * DAY),
      },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const exhaustedRefusal = await harness.switcher.status("cooper9");
    expect(exhaustedRefusal.split("\n")[0]).toContain('Refused: "cooper9" is exhausted');

    const disabledRefusal = await harness.switcher.status("cooper99");
    expect(disabledRefusal.split("\n")[0]).toContain('Refused: "cooper99" is disabled');

    const unknownRefusal = await harness.switcher.status("nonexistent");
    expect(unknownRefusal.split("\n")[0]).toContain('Refused: no connected account is labelled "nonexistent"');

    harness.setUsage("c9", { type: "invalid-key" });
    await harness.switcher.refresh();
    const invalidRefusal = await harness.switcher.status("cooper9");
    expect(invalidRefusal.split("\n")[0]).toContain('Refused: "cooper9" has an invalid key');

    const coolingHarness = createHarness({
      accounts: sentinelAccounts,
      stored: "c9",
      usageThrows: `usage error carrying ${SENTINEL_ALPHA}`,
    });
    await coolingHarness.switcher.init();
    const coolingReq = await sentWith(coolingHarness);
    await coolingHarness.switcher.onResponse({
      model: provider,
      request: coolingReq.request,
      response: new Response("rate limited", { status: 429 }),
    });
    const coolingRefusal = await coolingHarness.switcher.status("cooper9");
    expect(coolingRefusal.split("\n")[0]).toContain('Refused: "cooper9" is cooling down');

    const ambiguousHarness = createHarness({
      accounts: [
        { id: "c9", label: "cooper9", key: SENTINEL_ALPHA },
        { id: "c91", label: "cooper9", key: SENTINEL_BETA },
      ],
      stored: "c9",
    });
    await ambiguousHarness.switcher.init();
    const ambiguousRefusal = await ambiguousHarness.switcher.status("cooper9");
    expect(ambiguousRefusal.split("\n")[0]).toContain('Refused: 2 connected accounts are labelled "cooper9"');

    expectNoSecrets(
      [...SENTINELS, "sentinel-secret-key-gamma-777"],
      exhaustedRefusal,
      disabledRefusal,
      unknownRefusal,
      invalidRefusal,
      coolingRefusal,
      ambiguousRefusal,
    );
  });

  test("redacts an account label that contains the account's API key across status, switches, and syncs", async () => {
    const pastedKey = "fake-pasted-key-987654321";
    const dynamicAccounts = [
      { id: "cred_alpha", label: `Work ${pastedKey}`, key: pastedKey },
      { id: "cred_beta", label: "cooper95", key: "fake-key-beta-11111111" },
    ];
    const harness = createHarness({
      accounts: dynamicAccounts,
      loadAccounts: async () => dynamicAccounts.map(({ id, label }) => ({ id, label, disabled: false })),
      stored: "cred_beta",
    });
    const future = Date.parse("2099-01-01T00:00:00Z");
    harness.setUsage("cred_alpha", headroom(10, future));
    harness.setUsage("cred_beta", exhaustedMonthly(future + 86_400_000));
    await harness.switcher.init();
    await harness.switcher.refresh();

    const req = await sentWith(harness);
    expect(keyOf(req.request.headers)).toBe(pastedKey);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notifications[0]?.label).toBe("cred_alpha");

    const status = await harness.switcher.status();
    expect(status).toContain("cred_alpha");
    expectNoSecrets([pastedKey], status, harness.notifications);

    // Renaming the label to a clean value clears the redaction on the next sync.
    dynamicAccounts[0] = { id: "cred_alpha", label: "Renamed Work", key: pastedKey };
    const renamedStatus = await harness.switcher.status();
    expect(renamedStatus).toContain("Renamed Work");
    expectNoSecrets([pastedKey], renamedStatus);
  });

  test("does not redact normal labels when a test key is shorter than 8 characters", async () => {
    const harness = createHarness({
      accounts: [{ id: "c1", label: "work1", key: "k1" }],
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const status = await harness.switcher.status();
    expect(status).toContain("work1");
  });
});
