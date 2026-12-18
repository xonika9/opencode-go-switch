import type { Switcher } from "./switcher.ts";

/**
 * A fetch that runs every request through the switcher's hooks, for hosts that let a plugin supply the
 * transport instead of offering request and response hooks.
 */
export function createSwitchingFetch(
  switcher: Switcher,
  providerID: string,
  base: (request: Request) => Promise<Response>,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    const sent = { model: { providerID }, request };
    await switcher.onRequest(sent);
    let response: Response;
    try {
      response = await base(sent.request);
    } catch (error) {
      switcher.releaseRequest(sent.request);
      throw error;
    }
    const received = { ...sent, response, fetch: base };
    await switcher.onResponse(received);
    return received.response;
  };
}
