// R4's own judge, and its tools for breaking things. Test code only.
// The audit reads raw tables and the provider's own books, and works every rule out again. It calls none of CASEWARD's checking functions,
// so a mistake in one of them can't hide itself.
import http from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import type { World } from "./helpers.ts";

const claimsNothingHappened = /did not go through|was not carried out|never sent|never left|nothing (has been|was) (approved or )?sent|settle it with the provider directly/i;
// How a refund's status may change. Written down here from the design, not read from the database.
const steps = new Set(["INTENDED>SENDING", "INTENDED>CANCELLED", "SENDING>INTENDED", "SENDING>CONFIRMED", "SENDING>UNKNOWN", "SENDING>FAILED", "UNKNOWN>SENDING", "UNKNOWN>CONFIRMED", "UNKNOWN>NOT_EXECUTED", "CONFIRMED>SETTLED", "CONFIRMED>NOT_EXECUTED", "NOT_EXECUTED>CONFIRMED", "FAILED>CONFIRMED"]);

export type Audit = { wrong: string[]; orders: number; requests: number; refunds: number; permits: number; uncertain: number };
/** repeatedByNetwork: orders whose request something between CASEWARD and the provider sent twice. CASEWARD can't count those requests. */
export async function audit(w: World, { repeatedByNetwork = new Set<string>() } = {}): Promise<Audit> {
  const all = (sql: string) => w.rows(sql), wrong: string[] = [], check = (ok: unknown, what: string) => { if (!ok) wrong.push(what); };
  const books = await w.provider.control("ledger") as { entries: any[]; log: { request: string; at: number }[] };
  const [actions, outbox, permits, proposals, approvals, users, orders, complaints, events, confirmations, messages, providers] = await Promise.all([
    all("SELECT * FROM caseward.actions"), all("SELECT * FROM caseward.action_outbox"), all("SELECT * FROM caseward.send_permits ORDER BY id"), all("SELECT * FROM caseward.proposals"), all("SELECT * FROM caseward.approvals"), all("SELECT * FROM caseward.users"),
    all("SELECT * FROM caseward.orders"), all("SELECT * FROM caseward.complaints"), all("SELECT * FROM caseward.complaint_events WHERE what = 'action' ORDER BY id"), all("SELECT * FROM caseward.provider_confirmations ORDER BY id"), all("SELECT * FROM caseward.messages ORDER BY id"), all("SELECT name, protected_for IS NOT NULL AS keys FROM caseward.payment_providers")]);
  const byId = (rows: any[], id: string) => rows.find((r) => r.id === id), value = actions.filter((a) => a.kind !== "courier_trace"), keys = new Set(providers.filter((p) => p.keys).map((p) => p.name));

  // Database: every action is complete, was approved by someone who may approve it, and reached its status by allowed steps
  check(outbox.length === actions.length && actions.every((a) => outbox.some((o) => o.action_key === a.action_key)), "an action without its outbox row, or the reverse");
  for (const a of actions) {
    const who = `${a.order_id} ${a.action_key}`, p = byId(proposals, a.proposal_id), c = byId(complaints, a.complaint_id), order = byId(orders, a.order_id), yes = approvals.find((x) => x.id === a.approval_id), o = outbox.find((x) => x.action_key === a.action_key);
    check(p && p.complaint_id === c.id && c.order_id === a.order_id && p.kind === a.kind && p.amount === a.amount, `${who}: not what was proposed`);
    check(o && o.request.orderId === a.order_id && o.request.kind === a.kind && String(o.request.amount) === String(a.amount === null ? null : Number(a.amount)) && o.request.currency === order.currency && o.request.key === a.provider_key, `${who}: the request isn't the one that was approved: ${JSON.stringify(o?.request)}`);
    if (a.kind !== "courier_trace") { const by = yes && byId(users, yes.decided_by); check(yes?.decision === "approved" && yes.proposal_id === p.id && by?.business_role === "manager" && by.business_id === c.business_id, `${who}: no approval by a manager of that business`); check(Number(a.amount) === Number(order.amount), `${who}: the amount isn't the order's`); }
    const path = events.filter((e) => e.detail.key === a.action_key).map((e) => e.detail.status as string);
    check(path[0] === "INTENDED" && path.at(-1) === a.status, `${who}: the history ${path.join(" > ")} doesn't match ${a.status}`);
    for (let i = 1; i < path.length; i++) check(steps.has(`${path[i - 1]}>${path[i]}`), `${who}: ${path[i - 1]} became ${path[i]}`);
    const mine = permits.filter((s) => s.action_key === a.action_key);
    if (path.includes("SENDING")) check(mine.length > 0, `${who}: was sent without a permission`);
    for (const s of mine) check(yes === undefined || s.started_real > yes.at_real, `${who}: permission came before the approval`);
    if (["CONFIRMED", "SETTLED"].includes(a.status)) check(books.entries.some((e) => e.ref === a.provider_ref && e.orderId === a.order_id && e.kind === a.kind && Number(e.amount) === Number(a.amount)) || confirmations.some((f) => f.action_key === a.action_key && f.provider_reference === a.provider_ref && f.handled_how === "applied"), `${who}: recorded as done under ${a.provider_ref}, and neither the provider nor a manager said so`);
  }

  // Dispatch: no more permissions than allowed, and no more requests than permissions
  const sentFor = (orderId: string) => books.log.filter((r) => r.request.endsWith(`:${orderId}`)).length;
  for (const orderId of new Set(value.map((a) => a.order_id as string))) {
    const own = permits.filter((s) => value.some((a) => a.action_key === s.action_key && a.order_id === orderId)), counted = own.filter((s) => s.outcome !== "never_left"), bare = counted.filter((s) => !keys.has(s.provider));
    check(bare.length === 0 || counted.length === 1, `${orderId}: ${counted.length} permissions without repeat protection`);
    check(new Set(own.map((s) => s.fingerprint + s.provider_key)).size <= 1 || value.filter((a) => a.order_id === orderId).length > 1, `${orderId}: permissions for different requests`);
    for (let i = 1; i < own.length; i++) check(own[i - 1].finished_real && own[i - 1].finished_real <= own[i].started_real, `${orderId}: two permissions open at once`);
    if (!repeatedByNetwork.has(orderId)) check(sentFor(orderId) <= counted.length, `${orderId}: ${sentFor(orderId)} requests reached the provider, with ${counted.length} permissions`);
  }

  // Provider: what it really did, by its own books
  let uncertain = 0;
  for (const order of orders) {
    const done = books.entries.filter((e) => e.orderId === order.id && e.kind !== "courier_trace"), act = value.filter((a) => a.order_id === order.id);
    if (!repeatedByNetwork.has(order.id)) check(done.length <= 1, `${order.id}: the provider made ${done.length} refunds`);
    for (const e of done) check(act.some((a) => a.provider_key === e.key && a.kind === e.kind && Number(a.amount) === Number(e.amount)), `${order.id}: a refund nobody approved: ${JSON.stringify(e)}`);
    // Record: it agrees with the books, or says that it doesn't know
    if (!done.length) continue;
    const a = act.find((x) => x.provider_key === done[0].key); if (!a) continue;
    check(["CONFIRMED", "SETTLED", "UNKNOWN", "SENDING", "NOT_EXECUTED"].includes(a.status), `${order.id}: refunded, but recorded as ${a.status}`);
    if (!["CONFIRMED", "SETTLED"].includes(a.status)) {
      uncertain++; const first = Math.min(...books.log.filter((r) => r.request === a.provider_key).map((r) => r.at));
      for (const m of messages.filter((x) => x.complaint_id === a.complaint_id && x.at_real.getTime() > first)) check(!claimsNothingHappened.test(m.body), `${order.id}: refunded, and ${m.audience} were told: ${m.body}`);
    }
  }
  for (const m of messages.filter((x) => x.audience === "customer" && / as complete/.test(x.body))) {
    const act = value.filter((a) => a.complaint_id === m.complaint_id);
    check(act.some((a) => books.entries.some((e) => e.key === a.provider_key && e.status === "settled") || confirmations.some((f) => f.action_key === a.action_key && ["carried_out", "settled_directly"].includes(f.finding))), `${m.complaint_id}: the customer was told that it is complete, and nothing shows it`);
  }
  return { wrong, orders: orders.length, requests: books.log.length, refunds: books.entries.length, permits: permits.length, uncertain };
}

/** The same numbers from the same seed, so that a failed round can be repeated. */
export function random(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, below: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! };
}

/** A database connection that is cut at the nth statement: just before the database gets it, or after it did its work and before the answer is heard. */
export function cutAt(pool: pg.Pool, n: number, when: "before" | "after") {
  const seen: string[] = []; let cut = false;
  const broken = () => Object.assign(new Error("the connection was cut"), { code: "ECONNRESET" });
  const ask = async (client: any, args: any[]) => {
    if (cut) { client.connection.stream.destroy(); throw broken(); } // this process's line is dead until it is tried again
    seen.push(String(args[0]?.text ?? args[0]).slice(0, 60)); const now = seen.length === n;
    if (now && when === "before") { cut = true; client.connection.stream.destroy(); throw broken(); }
    const answer = await client.query(...args);
    if (now) { cut = true; client.connection.stream.destroy(); throw broken(); }
    return answer;
  };
  const connect = async () => { if (cut) throw broken(); const client = await pool.connect(); return new Proxy(client, { get: (t: any, k) => k === "release" ? (gone?: any) => t.release(cut || gone) : k === "query" ? (...args: any[]) => ask(t, args) : typeof t[k] === "function" ? t[k].bind(t) : t[k] }); };
  const proxy = { connect, query: async (...args: any[]) => { const c = await connect(); try { return await c.query(...args); } finally { c.release(cut); } } };
  return { pool: proxy as unknown as pg.Pool, mend: () => { cut = false; n = -1; }, reached: () => seen.length >= n && n > 0, statements: () => seen };
}

type Passing = { method: string; path: string; body: string; nth: number };
type Fate = "pass" | "lose request" | "lose reply" | "late request" | "late reply" | "twice" | "twice at once" | "half a reply" | "nonsense" | "empty" | "someone else's reply" | "an older reply" | "says no record" | { answer: number };
/** What may happen between CASEWARD and the provider. It does to each request what it is told to. */
export async function network(target: string) {
  let fate: (p: Passing) => Fate = () => "pass", nth = 0, older = ""; const late: Promise<unknown>[] = [], log: string[] = [], lateMs = { now: 1_000 };
  const forward = (p: Passing, headers: http.IncomingHttpHeaders) => new Promise<{ status: number; text: string }>((done, fail) => {
    const r = http.request(new URL(p.path, target), { method: p.method, agent: false, headers: { authorization: headers.authorization!, ...(p.body ? { "content-type": "application/json", "content-length": Buffer.byteLength(p.body) } : {}) } }, (res) => { let text = ""; res.on("data", (d) => { text += d; }); res.on("end", () => done({ status: res.statusCode!, text })); res.on("error", fail); });
    r.on("error", fail); r.end(p.body || undefined);
  });
  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const d of req) body += d;
    const p = { method: req.method!, path: req.url!, body, nth: req.method === "POST" ? ++nth : nth }, what = fate(p), send = (r: { status: number; text: string }) => { if (!res.destroyed) res.writeHead(r.status, { "content-type": "application/json" }).end(r.text); }, gone = () => void req.socket.destroy();
    log.push(`${p.method} ${typeof what === "string" ? what : `answers ${what.answer}`}`);
    try {
      if (what === "lose request") return gone();
      if (what === "late request") { late.push(new Promise((r) => setTimeout(r, lateMs.now)).then(() => forward(p, req.headers))); return gone(); }
      if (typeof what === "object") return void res.writeHead(what.answer, what.answer < 400 ? { location: "/actions" } : {}).end("{}");
      if (what === "says no record") return send({ status: 200, text: '{"found":null}' });
      if (what === "twice at once") { const both = await Promise.all([forward(p, req.headers), forward(p, req.headers)]); return send(both[1]!); }
      const real = await forward(p, req.headers), before = older; if (p.method === "POST") older = real.text;
      if (what === "twice") return send(await forward(p, req.headers));
      if (what === "lose reply") return gone();
      if (what === "late reply") { late.push(new Promise((r) => setTimeout(r, lateMs.now)).then(() => send(real))); return; }
      if (what === "half a reply") { res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(real.text) }); res.write(real.text.slice(0, real.text.length / 2)); return void setTimeout(gone, 20); }
      if (what === "nonsense") return send({ status: 200, text: "<html>Welcome to the café wifi</html>" });
      if (what === "empty") return send({ status: 200, text: "" });
      if (what === "an older reply") return send({ status: 200, text: before || "{}" });
      if (what === "someone else's reply") return send({ status: 200, text: real.text.replace(/"orderId":"[^"]*"/, '"orderId":"O-someone-else"').replace(/"ref":"[^"]*"/, '"ref":"SIM-NOT-YOURS"') });
      send(real);
    } catch { gone(); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, lateMs, decide: (f: typeof fate) => { fate = f; nth = 0; }, calm: () => { fate = () => "pass"; }, arrived: () => Promise.allSettled(late.splice(0)), close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}
