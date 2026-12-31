// SIMULATED courier and payment provider. Not a real integration. Runs as its own process with its own ledger file, as a real provider would:
// CASEWARD can't share a database transaction with it, and killing a worker doesn't undo what it did.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

type Entry = { ref: string; key: string; kind: string; orderId: string; amount: number | null; status: "accepted" | "settled"; result?: unknown };
type Mode = { down: boolean; courierDown: boolean; honoursKeys: boolean; reject: boolean; loseReply: boolean; replyAfterMs: number };

const file = process.env.LEDGER_FILE;
const ledger = new Map<string, Entry>();
const scans = new Map<string, unknown>();
if (file && existsSync(file)) for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) { const e = JSON.parse(line); ledger.set(e.ref, e); }
const record = (e: Entry) => { ledger.set(e.ref, e); if (file) appendFileSync(file, JSON.stringify(e) + "\n"); };
const mode: Mode = { down: false, courierDown: false, honoursKeys: true, reject: false, loseReply: false, replyAfterMs: 0 };
let requests = 0;

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://provider");
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  const reply = (code: number, value: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ simulated: true, ...(value as object) }));
  const route = `${req.method} ${url.pathname}`;

  // Demo and test controls
  if (route === "POST /control/mode") return reply(200, Object.assign(mode, body));
  if (route === "POST /control/scans") { scans.set(body.orderId, body.scans); return reply(200, {}); }
  if (route === "POST /control/settle") {
    const open = [...ledger.values()].filter((e) => e.orderId === body.orderId && e.status === "accepted");
    for (const e of open) record({ ...e, status: "settled", ...(body.result ? { result: body.result } : {}) });
    return reply(200, { settled: open.length });
  }
  if (route === "GET /control/ledger") return reply(200, { entries: [...ledger.values()], requests });

  // Courier
  if (route === "GET /scans") return mode.courierDown ? reply(503, { error: "courier system unavailable" }) : reply(200, { scans: scans.get(url.searchParams.get("orderId") ?? "") ?? null });

  // Refunds, replacements and courier traces
  if (mode.down) return reply(503, { error: "provider unavailable" });
  if (route === "GET /actions") return reply(200, { honoursKeys: mode.honoursKeys, found: [...ledger.values()].find((e) => e.key === url.searchParams.get("key")) ?? null });
  if (route === "POST /actions") {
    requests++;
    if (mode.reject) return reply(422, { error: "declined by provider" });
    let entry = mode.honoursKeys ? [...ledger.values()].find((e) => e.key === body.key) : undefined;
    if (!entry) { entry = { ref: `SIM-${ledger.size + 1}-${Date.now().toString(36)}`, key: body.key, kind: body.kind, orderId: body.orderId, amount: body.amount ?? null, status: "accepted" }; record(entry); }
    process.send?.({ committed: entry.key });
    if (mode.replyAfterMs) await new Promise((r) => setTimeout(r, mode.replyAfterMs));
    if (mode.loseReply) return req.socket.destroy(); // it happened, but the caller never hears back
    return reply(200, { found: entry });
  }
  return reply(404, { error: "no such page" });
});
server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => process.send?.({ port: (server.address() as any).port }));
