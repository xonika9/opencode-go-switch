import type { Switcher } from "./switcher.js";

export function createSwitchingFetch(
  switcher: Switcher,
  providerID: string,
  base: (request: Request) => Promise<Response>,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    const sent = { model: { providerID }, request };
    sent.request.signal.throwIfAborted();
    await switcher.onRequest(sent);
    if (sent.request.signal.aborted) {
      switcher.releaseRequest(sent.request);
      sent.request.signal.throwIfAborted();
    }
    let response: Response;
    try {
      response = await base(sent.request);
    } catch (error) {
      switcher.releaseRequest(sent.request);
      throw error;
    }
    const received = { ...sent, response, fetch: base };
    await switcher.onResponse(received);
    if (sent.request.signal.aborted) {
      void received.response.body?.cancel().catch(() => undefined);
      sent.request.signal.throwIfAborted();
    }
    return received.response;
  };
}
