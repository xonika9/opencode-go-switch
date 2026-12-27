import { describe, expect, test } from "bun:test";
import { createSwitchingFetch } from "../src/fetch.js";
import type { HttpRequestInput, HttpResponseInput, Switcher } from "../src/switcher.js";

function fakeSwitcher(handlers: {
  onRequest?: (input: HttpRequestInput) => Promise<void>;
  onResponse?: (input: HttpResponseInput) => Promise<void>;
}): Switcher {
  return {
    init: async () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    refresh: async () => undefined,
    status: async () => "",
    listAccounts: () => [],
    onRequest: handlers.onRequest ?? (async () => undefined),
    releaseRequest: () => {},
    onResponse: handlers.onResponse ?? (async () => undefined),
    onRetry: async () => undefined,
  };
}

describe("createSwitchingFetch", () => {
  test("accepts a string URL and RequestInit, running onRequest, base, and onResponse in order", async () => {
    const order: string[] = [];
    let seenProvider: string | undefined;
    const seen: { auth: string | null; body?: string; method?: string } = { auth: null };

    const base = async (request: Request): Promise<Response> => {
      order.push("base");
      seen.method = request.method;
      seen.auth = request.headers.get("authorization");
      seen.body = await request.text();
      return new Response("ok", { status: 200 });
    };

    const switcher = fakeSwitcher({
      onRequest: async (input) => {
        order.push("onRequest");
        seenProvider = input.model.providerID;
        const headers = new Headers(input.request.headers);
        headers.set("authorization", "Bearer injected-key");
        input.request = new Request(input.request, { headers });
      },
      onResponse: async (input) => {
        order.push("onResponse");
        expect(input.model.providerID).toBe("opencode-go");
        expect(input.fetch).toBe(base);
        expect(input.response.status).toBe(200);
      },
    });

    const switchingFetch = createSwitchingFetch(switcher, "opencode-go", base);
    const response = await switchingFetch("https://opencode.ai/zen/go/v1/messages", {
      method: "POST",
      headers: { "x-custom": "1", authorization: "Bearer original" },
      body: JSON.stringify({ hi: true }),
    });

    expect(order).toEqual(["onRequest", "base", "onResponse"]);
    expect(seenProvider).toBe("opencode-go");
    expect(seen.method).toBe("POST");
    expect(seen.auth).toBe("Bearer injected-key");
    expect(seen.body).toBe(JSON.stringify({ hi: true }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  test("accepts a URL instance with RequestInit", async () => {
    const seen: { url?: string; header: string | null } = { header: null };

    const base = async (request: Request): Promise<Response> => {
      seen.url = request.url;
      seen.header = request.headers.get("x-trace");
      return new Response("url-ok", { status: 200 });
    };

    const switchingFetch = createSwitchingFetch(fakeSwitcher({}), "custom-provider", base);
    const response = await switchingFetch(new URL("https://example.test/v1/chat"), {
      method: "POST",
      headers: { "x-trace": "abc" },
      body: "payload",
    });

    expect(seen.url).toBe("https://example.test/v1/chat");
    expect(seen.header).toBe("abc");
    expect(await response.text()).toBe("url-ok");
  });

  test("accepts a Request instance with and without RequestInit overrides", async () => {
    const seen: Array<{ method: string; header: string | null; body: string }> = [];
    const base = async (request: Request): Promise<Response> => {
      seen.push({
        method: request.method,
        header: request.headers.get("x-mode"),
        body: await request.text(),
      });
      return new Response("req-ok", { status: 200 });
    };

    const switchingFetch = createSwitchingFetch(fakeSwitcher({}), "opencode-go", base);

    const direct = new Request("https://example.test/v1/direct", {
      method: "POST",
      headers: { "x-mode": "direct" },
      body: "one",
    });
    await switchingFetch(direct);

    const overridden = new Request("https://example.test/v1/override", {
      method: "POST",
      headers: { "x-mode": "initial" },
      body: "two",
    });
    await switchingFetch(overridden, { headers: { "x-mode": "overridden" } });

    expect(seen).toEqual([
      { method: "POST", header: "direct", body: "one" },
      { method: "POST", header: "overridden", body: "two" },
    ]);
  });

  test("returns the replacement response produced by onResponse", async () => {
    const base = async (request: Request): Promise<Response> => {
      if (request.headers.get("authorization") === "Bearer first") {
        return new Response("limited", { status: 429 });
      }
      return new Response("retried-ok", { status: 200 });
    };

    const switcher = fakeSwitcher({
      onResponse: async (input) => {
        if (input.response.status === 429 && input.fetch !== undefined) {
          input.response = await input.fetch(
            new Request(input.request.url, { headers: { authorization: "Bearer second" } }),
          );
        }
      },
    });

    const switchingFetch = createSwitchingFetch(switcher, "opencode-go", base);
    const response = await switchingFetch("https://example.test/v1/messages", {
      headers: { authorization: "Bearer first" },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("retried-ok");
  });

  test("propagates base rejection without invoking onResponse", async () => {
    let responseHookCalled = false;
    const failure = new Error("network down");
    const base = async (): Promise<Response> => {
      throw failure;
    };

    const switcher = fakeSwitcher({
      onResponse: async () => {
        responseHookCalled = true;
      },
    });

    const switchingFetch = createSwitchingFetch(switcher, "opencode-go", base);
    await expect(switchingFetch("https://example.test/v1/messages")).rejects.toBe(failure);
    expect(responseHookCalled).toBe(false);
  });

  test("rejects an already-aborted Request or signal without calling onRequest or base", async () => {
    let onRequestCalls = 0;
    let baseCalls = 0;
    const switcher = fakeSwitcher({
      onRequest: async () => {
        onRequestCalls += 1;
      },
    });
    const base = async (): Promise<Response> => {
      baseCalls += 1;
      return new Response("ok", { status: 200 });
    };
    const switchingFetch = createSwitchingFetch(switcher, "opencode-go", base);
    const controller = new AbortController();
    const reason = new DOMException("aborted before send", "AbortError");
    controller.abort(reason);

    const abortedRequest = new Request("https://example.test/v1/messages", { signal: controller.signal });
    await expect(switchingFetch(abortedRequest)).rejects.toBe(reason);
    await expect(
      switchingFetch("https://example.test/v1/messages", { signal: controller.signal }),
    ).rejects.toBe(reason);

    expect(onRequestCalls).toBe(0);
    expect(baseCalls).toBe(0);
  });
});
