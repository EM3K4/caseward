// How CASEWARD talks to the courier and payment provider.
export type ProviderRecord = { ref: string; key: string; status: "accepted" | "settled"; result?: Record<string, unknown> };
export class ProviderRejected extends Error {}   // it answered, and said no: nothing happened
export class ProviderUnreachable extends Error {} // no usable answer: it may or may not have happened

/** The courier gets three times as long as the payment provider: 15 seconds, unless told otherwise. */
export const providerClient = (base: string, timeoutMs = 5_000) => {
  const call = async (method: string, path: string, body?: unknown, limitMs = timeoutMs): Promise<any> => {
    let response: Response;
    try {
      response = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}), signal: AbortSignal.timeout(limitMs) });
      if (response.ok) return await response.json();
    } catch (error) {
      throw new ProviderUnreachable(`no answer from the provider (${(error as Error).name})`);
    }
    if (response.status >= 400 && response.status < 500 && ![408, 409, 425, 429].includes(response.status)) throw new ProviderRejected(`the provider refused (${response.status})`);
    throw new ProviderUnreachable(`the provider failed (${response.status})`);
  };
  return {
    scans: async (orderId: string): Promise<Record<string, unknown> | null> => (await call("GET", `/scans?orderId=${encodeURIComponent(orderId)}`, undefined, timeoutMs * 3)).scans,
    find: async (key: string): Promise<{ honoursKeys: boolean; found: ProviderRecord | null }> => call("GET", `/actions?key=${encodeURIComponent(key)}`),
    send: async (request: { key: string; kind: string; orderId: string; amount: number | null }): Promise<ProviderRecord> => (await call("POST", "/actions", request)).found,
  };
};
export type Provider = ReturnType<typeof providerClient>;
