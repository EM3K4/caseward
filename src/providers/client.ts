// How CASEWARD asks the courier what happened to a parcel. Reading only. Payments are in src/dispatch/payments.ts, which workers never load.
export class ProviderRejected extends Error {}    // it answered, and said no
export class ProviderUnreachable extends Error {} // no usable answer

export const courierClient = (base: string, timeoutMs = 15_000) => ({
  scans: async (orderId: string): Promise<Record<string, unknown> | null> => {
    let response: Response;
    try {
      response = await fetch(`${base}/scans?orderId=${encodeURIComponent(orderId)}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return ((await response.json()) as any).scans;
    } catch (error) {
      throw new ProviderUnreachable(`no answer from the courier (${(error as Error).name})`);
    }
    if (response.status >= 400 && response.status < 500 && ![408, 409, 425, 429].includes(response.status)) throw new ProviderRejected(`the courier refused (${response.status})`);
    throw new ProviderUnreachable(`the courier failed (${response.status})`);
  },
});
export type Courier = ReturnType<typeof courierClient>;
