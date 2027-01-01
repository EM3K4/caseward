// Talks to the payment provider. One call here is at most one request: a new connection each time, no redirects followed, nothing resent.
// Node's plain http client is used on purpose. Its newer fetch resends by itself after some replies, such as 307 and 421.
import http from "node:http";
import https from "node:https";

export type Request = { key: string; kind: string; orderId: string; amount: number | null; currency: string };
export type Found = { ref: string; settled: boolean; result?: unknown };
export type Sent =
  | ({ how: "accepted"; why: string } & Found)
  | { how: "refused"; why: string }     // it answered this request with a clear no
  | { how: "never_left"; why: string }  // we know that nothing was sent, because we watched it not happen
  | { how: "unclear"; why: string };    // anything else. It may have happened, or may still
export type Look = ({ how: "found"; why: string } & Found) | { how: "not_found" | "unavailable"; why: string };

type Reply = { status: number; body: any };
class NeverLeft extends Error {}

/** mayStart is asked once the connection is open and before the first byte of the request is written. */
const once = (base: string, method: "GET" | "POST", path: string, token: string, limitMs: number, body?: object, mayStart: () => boolean = () => true) => new Promise<Reply>((done, fail) => {
  const url = new URL(path, base), secure = url.protocol === "https:", text = body && JSON.stringify(body); let connected = false;
  const request = (secure ? https : http).request(url, { method, agent: false, headers: { authorization: `Bearer ${token}`, ...(text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {}) } });
  const timer = setTimeout(() => request.destroy(new Error(`no full answer within ${limitMs} ms`)), limitMs);
  const end = (act: () => void) => { clearTimeout(timer); act(); };
  request.on("socket", (socket) => socket.once("connect", () => { connected = true; }).once(secure ? "secureConnect" : "connect", () => {
    if (mayStart()) request.end(text); else request.destroy(new NeverLeft("held up too long after permission was given"));
  }));
  request.on("error", (error: any) => end(() => {
    const refused = !connected && (error.errors ?? [error]).every((e: any) => e.code === "ECONNREFUSED"); // for a name with several addresses, every one of them refused
    fail(refused ? new NeverLeft("connection refused") : error);
  }));
  request.on("response", (response) => {
    const parts: Buffer[] = []; let size = 0;
    response.on("data", (d: Buffer) => { parts.push(d); if ((size += d.length) > 65_536) request.destroy(new Error("the answer is too long")); });
    response.on("error", (error) => end(() => fail(error)));
    response.on("end", () => end(() => { try { done({ status: response.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()) }); } catch { done({ status: response.statusCode!, body: undefined }); } }));
  });
});
/** The same key isn't enough: the record must be for this order, this amount and this kind of action. */
const isAbout = (e: any, r: Request) => e.key === r.key && e.kind === r.kind && e.orderId === r.orderId && e.amount === r.amount;
const reason = (error: unknown) => String((error as { code?: string }).code ?? (error as Error).message).slice(0, 100);
const read = (e: any): Found | undefined => (typeof e?.ref === "string" && e.ref && ["accepted", "settled"].includes(e.status) ? { ref: e.ref, settled: e.status === "settled", result: e.result } : undefined);

// The simulated provider documents these as "checked and turned down, nothing done". Any other answer is unclear, including every other 4xx.
const clearNo = [400, 401, 422];

export const paymentsClient = (base: string, token: string, limitMs = 5_000) => ({
  send: async (request: Request, mayStart: () => boolean): Promise<Sent> => {
    let reply: Reply;
    try { reply = await once(base, "POST", "/actions", token, limitMs, request, mayStart); } catch (error) { return { how: error instanceof NeverLeft ? "never_left" : "unclear", why: reason(error) }; }
    const e = reply.body?.found, found = read(e);
    if (reply.status === 200 && found && isAbout(e, request)) return { how: "accepted", why: found.ref, ...found };
    return { how: clearNo.includes(reply.status) ? "refused" : "unclear", why: reply.status === 200 ? "the answer is about something else" : `answered ${reply.status}` };
  },
  /** Asking changes nothing, so it may be repeated. */
  find: async (request: Request): Promise<Look> => {
    try {
      const { status, body } = await once(base, "GET", `/actions?key=${encodeURIComponent(request.key)}`, token, limitMs), found = read(body?.found);
      if (status === 200 && found && isAbout(body.found, request)) return { how: "found", why: found.ref, ...found };
      if (status === 200 && body?.found === null) return { how: "not_found", why: "it has no record" };
      return { how: "unavailable", why: status === 200 ? "the answer is about something else" : `answered ${status}` };
    } catch (error) { return { how: "unavailable", why: reason(error) }; }
  },
});
export type Payments = ReturnType<typeof paymentsClient>;
