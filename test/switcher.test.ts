import { describe, expect, test } from "bun:test";
import { createSwitcher } from "../src/switcher.ts";
import type { RetryInput, SwitcherOptions } from "../src/switcher.ts";
import type { UsageResult } from "../src/usage.ts";
import { createHarness, DAY, jsonRequest, keyOf, MINUTE, T0, usage, win } from "./support.ts";
import type { FakeAccount, Notification } from "./support.ts";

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
    expect(harness.notifications).toEqual([{ label: "cooper9", reason: "startup: earliest monthly reset" }]);
  }, 10_000);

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

  test("never throws when the credential cannot be resolved", async () => {
    const harness = createHarness({ accounts: [accounts[0]!], unresolvable: ["c9"] });
    await harness.switcher.init();

    const input = { model: provider, request: jsonRequest() };
    await harness.switcher.onRequest(input);

    expect(input.request.headers.get("authorization")).toBe("Bearer opencode-managed");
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

  test("a 429 whose usage read reports an invalid key marks it and retries on the next account", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + 2 * DAY), c95: headroom(20, T0 + 5 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    harness.setUsage("c9", { type: "invalid-key" });

    const requestInput = await sentWith(harness);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(await harness.switcher.status()).toContain("cooper9 - invalid key");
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

  test("a 401 marks the key invalid and retries on the next account", async () => {
    const harness = createHarness({ accounts, stored: "c9", usage: { c95: headroom(20, T0 + 2 * DAY) } });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const requestInput = await sentWith(harness);
    const responseInput = {
      model: provider,
      request: requestInput.request,
      response: new Response("nope", { status: 401 }),
    };
    await harness.switcher.onResponse(responseInput);

    expect(responseInput.response.status).toBe(200);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(harness.notifications).toEqual([{ label: "cooper95", reason: "cooper9 invalid key" }]);
    expect(await harness.switcher.status()).toContain("cooper9 - invalid key");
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

  test("merely cooling down or unknown accounts keep OpenCode's retry untouched", async () => {
    const harness = createHarness({ accounts, stored: "c9", usageThrows: true });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    const limited = new Response("rate limited", { status: 429 });
    const responseInput = { model: provider, request: requestInput.request, response: limited };
    await harness.switcher.onResponse(responseInput);
    expect(responseInput.response.status).toBe(200);

    const decision: RetryInput = { error: { status: 429 }, attempt: 1, decision: { retry: true, delay: 1_000 } };
    await harness.switcher.onRetry(decision);
    expect(decision.decision).toEqual({ retry: true, delay: 1_000 });
  });

  test("OpenCode's retry is declined for 429 and 402 only when every account is confirmed out", async () => {
    const decide = async (harness: ReturnType<typeof createHarness>, status: number) => {
      const input: RetryInput = { error: { status }, attempt: 1, decision: { retry: true, delay: 1_000 } };
      await harness.switcher.onRetry(input);
      return input.decision;
    };
    const declined = { retry: false } as const;
    const untouched = { retry: true, delay: 1_000 } as const;

    const invalidAndDisabled = createHarness({
      accounts: [accounts[0]!, { ...accounts[1]!, disabled: true }],
      usage: { c9: { type: "invalid-key" } },
    });
    await invalidAndDisabled.switcher.init();
    await invalidAndDisabled.switcher.refresh();
    expect(await decide(invalidAndDisabled, 429)).toEqual(declined);
    expect(await decide(invalidAndDisabled, 402)).toEqual(declined);
    expect(await decide(invalidAndDisabled, 500)).toEqual(untouched);

    const none = createHarness({ accounts: [] });
    await none.switcher.init();
    expect(await decide(none, 429)).toEqual(untouched);
  });

  test("a limit reads the other accounts' usage again for the next decision", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: headroom(20, T0 + DAY), c95: headroom(20, T0 + 5 * DAY) },
      options: { pollIntervalMs: 0 },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();
    const requestInput = await sentWith(harness);
    harness.reads.length = 0;
    harness.setUsage("c9", exhaustedMonthly(T0 + DAY));

    await harness.switcher.onResponse({
      model: provider,
      request: requestInput.request,
      response: new Response("rate limited", { status: 429 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(harness.reads).toContain("c95");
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

  test("after one usage read runs out its budget, later accounts in the same request skip the wait", async () => {
    const harness = createHarness({
      accounts: allAccounts,
      stored: "c9",
      usageStalls: ["c9", "c95", "c99"],
      options: { limitUsageBudgetMs: 200 },
      respond: () => new Response("rate limited", { status: 429 }),
    });
    await harness.switcher.init();

    const requestInput = await sentWith(harness);
    const first = new Response("rate limited", { status: 429 });
    const started = Date.now();
    const responseInput = { model: provider, request: requestInput.request, response: first };
    await harness.switcher.onResponse(responseInput);
    const elapsed = Date.now() - started;

    expect(harness.sent.map((sent) => sent.key)).toEqual([KEY_C95, KEY_C99]);
    expect(responseInput.response).toBe(first);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(400);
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

  test("a response without recorded state never retries a blocked account", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: exhaustedMonthly(T0 + 10 * DAY), c95: headroom(20, T0 + 20 * DAY) },
    });
    await harness.switcher.init();
    await harness.switcher.refresh();

    const input = {
      model: provider,
      request: jsonRequest(),
      response: new Response("rate limited", { status: 429 }),
    };
    await harness.switcher.onResponse(input);

    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.key).toBe(KEY_C95);
    expect(input.response.status).toBe(200);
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

  test("shows one decimal only for a nearly full window", async () => {
    const harness = createHarness({
      accounts,
      stored: "c9",
      usage: { c9: { type: "usage", usage: usage({ rolling: win(99.42), weekly: win(12.6), monthly: win(100) }) } },
    });
    await harness.switcher.init();

    const text = await harness.switcher.status();

    expect(text).toContain("5h 99.4% · weekly 13% · monthly 100%");
    expect(text).toContain("cooper9 (current) - exhausted: monthly until next poll");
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

  test("refreshes usage it has not polled yet", async () => {
    const harness = createHarness({ accounts, stored: "c95", usage: { c95: headroom(42, T0 + 3 * DAY) } });
    await harness.switcher.init();

    expect(await harness.switcher.status()).toContain("monthly 42%");
  });

  test("an empty account list produces a helpful status", async () => {
    const harness = createHarness({ accounts: [] });
    await harness.switcher.init();

    const text = await harness.switcher.status();
    expect(text.split("\n")[0]).toBe("Go Switch 1.0.0");
    expect(text).toContain("0 connected");
    expect(text).toContain("No OpenCode Go keys are connected");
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
    // The retry was attempted on the next account, and its failure left the original response.
    expect(fetchFails.activated).toEqual(["c95"]);
    expect(responseInput.response).toBe(limited);
    await fetchFails.switcher.onRetry({
      error: { status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 500 },
    });
  });
});

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createControlledHarness(input: {
  readonly accounts: readonly FakeAccount[];
  readonly stored?: string;
  readonly usage?: Readonly<Record<string, UsageResult>>;
  readonly usageThrows?: boolean;
  readonly options?: Partial<SwitcherOptions>;
  readonly onSaveCurrent?: (accountID: string) => Promise<void> | void;
  readonly onActivate?: (accountID: string) => Promise<void> | void;
  readonly onNotify?: (event: Notification) => Promise<void> | void;
}) {
  const usageResults = new Map<string, UsageResult>(Object.entries(input.usage ?? {}));
  const keys = new Map(input.accounts.map((account) => [account.id, account.key] as const));
  const saved: string[] = [];
  const activated: string[] = [];
  const notifications: Notification[] = [];
  const sent: Array<string | null> = [];
  let stored = input.stored;
  let now = T0;

  const switcher = createSwitcher({
    now: () => now,
    options: {
      pollIntervalMs: 60_000,
      fallbackCooldownMs: 15 * MINUTE,
      usageTimeoutMs: 100,
      limitUsageBudgetMs: 2_000,
      version: "1.0.0",
      connectHint: "Connect one in the test host.",
      ...input.options,
    },
    loadAccounts: async () =>
      input.accounts.map((account) => ({
        id: account.id,
        label: account.label,
        disabled: account.disabled === true,
      })),
    resolveKey: async (accountID) => {
      const key = keys.get(accountID);
      return key === undefined ? undefined : { key };
    },
    readUsage: async (credential) => {
      if (input.usageThrows === true) throw new Error("usage endpoint exploded");
      const account = input.accounts.find((item) => item.key === credential.key);
      return account === undefined ? { type: "unavailable" } : (usageResults.get(account.id) ?? { type: "unavailable" });
    },
    loadCurrent: async () => stored,
    saveCurrent: async (accountID) => {
      await input.onSaveCurrent?.(accountID);
      stored = accountID;
      saved.push(accountID);
    },
    activate: async (accountID) => {
      await input.onActivate?.(accountID);
      activated.push(accountID);
    },
    notify: async (event) => {
      await input.onNotify?.(event);
      notifications.push({ label: event.label, reason: event.reason });
    },
    fetch: async (request) => {
      sent.push(keyOf(request.headers));
      return new Response("ok", { status: 200 });
    },
  });

  return {
    switcher,
    saved,
    activated,
    notifications,
    sent,
    stored: () => stored,
    setUsage: (accountID: string, result: UsageResult) => usageResults.set(accountID, result),
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe("switch serialization and bounded side effects", () => {
  test("delayed saveCurrent/activate in onResponse serializes against status('cooper99') without leaving c95 persisted", async () => {
    const c95SaveStarted = deferred();
    const releaseC95Save = deferred();
    const releaseC95Activate = deferred();
    const harness = createControlledHarness({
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
    expect(harness.sent).toEqual([KEY_C95]);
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

  test("status('cooper99') holding the lock makes a racing onResponse reuse cooper99 instead of persisting cooper95", async () => {
    const c99SaveStarted = deferred();
    const releaseC99Save = deferred();
    const harness = createControlledHarness({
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
    expect(harness.sent).toEqual([KEY_C99]);
    expect(harness.stored()).toBe("c99");
    expect(harness.saved).toEqual(["c99"]);
    expect(harness.activated).toEqual(["c99"]);
    expect(harness.notifications).toEqual([{ label: "cooper99", reason: "explicitly selected" }]);
    expect(selectText).toContain("cooper99 (current)");
    expect(selectText).not.toContain("cooper95 (current)");
  });

  test("two blocked onRequests racing with delayed saveCurrent/activate switch once, while a sticky onRequest stays lock-free", async () => {
    const c95SaveStarted = deferred();
    const releaseC95Save = deferred();
    const releaseC95Activate = deferred();
    const harness = createControlledHarness({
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

    // A sticky request once current is already usable must not wait for serialize().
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
    const hangingActivate = createControlledHarness({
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

    // Subsequent switch must not be wedged by the timed-out activate().
    const afterSelect = await hangingActivate.switcher.status("cooper99");
    expect(hangingActivate.stored()).toBe("c99");
    expect(hangingActivate.activated).toEqual(["c99"]);
    expect(afterSelect).toContain("cooper99 (current)");
    expect(afterSelect).not.toContain("cooper95 (current)");

    const hangingNotify = createControlledHarness({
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
    expect(hangingNotify.sent).toEqual([KEY_C95]);
    expect(hangingNotify.stored()).toBe("c95");
    expect(hangingNotify.activated).toEqual(["c95"]);

    // Subsequent response switch must still complete cleanly.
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
    expect(hangingNotify.sent).toEqual([KEY_C95, KEY_C99]);
    expect(hangingNotify.stored()).toBe("c99");
    expect(hangingNotify.activated).toEqual(["c95", "c99"]);
    expect(hangingNotify.notifications).toEqual([{ label: "cooper99", reason: "cooper95 monthly limit" }]);
  }, 10_000);

  test("a short cooldown that expires while waiting on serialize() still reports the captured cause", async () => {
    const c9SaveStarted = deferred();
    const releaseC9Save = deferred();
    const harness = createControlledHarness({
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

    // Hold serialize() while switching to cooper9 so onResponse must queue behind it.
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

    // Expire cooper9's 1s cooldown while onResponse is queued on serialize().
    harness.setNow(T0 + 2_000);
    releaseC9Save.resolve();
    await Promise.all([selectPromise, responsePromise]);

    expect(resp.response.status).toBe(200);
    expect(harness.sent).toEqual([KEY_C95]);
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
