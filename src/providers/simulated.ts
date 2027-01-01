// SIMULATED courier and payment provider. Not a real integration. Runs as its own process with its own books, as a real provider would:
// CASEWARD can't share a database transaction with it, and killing a worker or a dispatcher doesn't undo what it did.
// Its books are a file, or, where there is no lasting disk, a table that CASEWARD's logins can't touch. They are read again after a restart.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

type Entry = { ref: string; key: string; kind: string; orderId: string; amount: number | null; status: "accepted" | "settled"; result?: unknown };
type Line = Entry | { request: string; at: number };
type Mode = { down: boolean; courierDown: boolean; honoursKeys: boolean; lookup: boolean; reject: boolean; loseReply: boolean; replyAfterMs: number; executeAfterMs: number; hideRecords: boolean; answerWith: number };

const { LEDGER_FILE: file, LEDGER_URL, PROVIDER_TOKEN: token, PROVIDER_NAME: name = "simulated", PORT = "0" } = process.env;
if (!token) { console.error("PROVIDER_TOKEN is needed"); process.exit(1); }
const mode: Mode = { down: false, courierDown: false, honoursKeys: /^simulated(-keys-only)?$/.test(name), lookup: /^simulated(-lookup-only)?$/.test(name), reject: false, loseReply: false, replyAfterMs: 0, executeAfterMs: 0, hideRecords: false, answerWith: 0 };
const scans = new Map<string, unknown>();

// The books: every request that arrived, and every refund made or changed. Lines are only ever added.
type Books = { lines: () => Promise<Line[]>; add: (line: Line) => Promise<void> };
/** One change to the books at a time, even if two copies of this program share them. */
let alone: <T>(work: (books: Books) => Promise<T>) => Promise<T>;
if (LEDGER_URL) {
  const { inTransaction, openPool } = await import("../db/connect.ts"), pool = openPool(LEDGER_URL, "simulated-provider", 2);
  alone = async (work) => {
    const db = await pool.connect();
    try {
      return await inTransaction(db, async () => {
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended('sim_provider', 0))");
        return work({ lines: async () => (await db.query("SELECT line FROM sim_provider.ledger ORDER BY id")).rows.map((r) => r.line), add: async (line) => { await db.query("INSERT INTO sim_provider.ledger (line) VALUES ($1)", [JSON.stringify(line)]); } });
      });
    } finally { db.release(); }
  };
} else {
  const kept: Line[] = file && existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  let last: Promise<unknown> = Promise.resolve();
  const books: Books = { lines: async () => kept, add: async (line) => { kept.push(line); if (file) appendFileSync(file, JSON.stringify(line) + "\n"); } };
  alone = (work) => { const mine = last.then(() => work(books)); last = mine.catch(() => {}); return mine; };
}
const entriesIn = (lines: Line[]) => [...new Map(lines.filter((l): l is Entry => "ref" in l).map((e) => [e.ref, e])).values()];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Makes the refund. Nothing outside this process can see whether, or when, this line was reached. */
const execute = (body: any) => alone(async (books) => {
  const entries = entriesIn(await books.lines()), same = mode.honoursKeys ? entries.find((e) => e.key === body.key) : undefined;
  if (same) return (["kind", "orderId", "amount"] as const).every((k) => same[k] === (body[k] ?? null)) ? same : undefined;
  const entry: Entry = { ref: `SIM-${entries.length + 1}-${Date.now().toString(36)}`, key: body.key, kind: body.kind, orderId: body.orderId, amount: body.amount ?? null, status: "accepted" };
  await books.add(entry); return entry;
});

const server = createServer(async (req, res) => {
  const reply = (code: number, value: unknown, headers = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify({ simulated: true, ...(value as object) }));
  try {
    const url = new URL(req.url ?? "/", "http://provider"), chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}, route = `${req.method} ${url.pathname}`;

    // Courier. Open to anyone who knows the address
    if (route === "GET /scans") return mode.courierDown ? reply(503, { error: "courier system unavailable" }) : reply(200, { scans: scans.get(url.searchParams.get("orderId") ?? "") ?? null });

    // Everything else needs the payment token
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { error: "who are you?" });

    // Demo and test controls
    if (route === "POST /control/mode") return reply(200, Object.assign(mode, body));
    if (route === "POST /control/scans") { scans.set(body.orderId, body.scans); return reply(200, {}); }
    if (route === "POST /control/settle") return reply(200, { settled: await alone(async (books) => {
      const open = entriesIn(await books.lines()).filter((e) => e.orderId === body.orderId && e.status === "accepted");
      for (const e of open) await books.add({ ...e, status: "settled", ...(body.result ? { result: body.result } : {}) });
      return open.length;
    }) });
    if (route === "GET /control/ledger") { const lines = await alone((books) => books.lines()), requests = lines.filter((l) => "request" in l); return reply(200, { entries: entriesIn(lines), requests: requests.length, log: requests }); }

    // Refunds, replacements and courier traces
    if (route === "POST /actions") await alone((books) => books.add({ request: body.key, at: Date.now() }));
    if (mode.down) return reply(503, { error: "provider unavailable" });
    if (mode.answerWith) return reply(mode.answerWith, { error: "not here" }, mode.answerWith < 400 ? { location: "/actions" } : {});
    if (route === "GET /actions") {
      if (!mode.lookup) return reply(404, { error: "no such page" });
      const key = url.searchParams.get("key"); return reply(200, { found: mode.hideRecords ? null : entriesIn(await alone((books) => books.lines())).find((e) => e.key === key) ?? null });
    }
    if (route === "POST /actions") {
      if (mode.reject) return reply(422, { error: "declined by provider" });
      if (mode.executeAfterMs) { setTimeout(() => void execute(body), mode.executeAfterMs); return req.socket.destroy(); } // it took the request, the line went dead, and it acts later
      const entry = await execute(body);
      if (!entry) return reply(409, { error: "that key was used for something else" });
      process.send?.({ committed: entry.key });
      if (mode.replyAfterMs) await wait(mode.replyAfterMs);
      if (mode.loseReply) return req.socket.destroy(); // it happened, but the caller never hears back
      return reply(200, { found: entry });
    }
    return reply(404, { error: "no such page" });
  } catch { if (!res.headersSent) reply(500, { error: "the simulated provider failed" }); }
});
server.listen(Number(PORT), "127.0.0.1", () => process.send?.({ port: (server.address() as any).port }));
