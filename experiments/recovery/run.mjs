// Starts a private Postgres and a simulated refund provider, kills workers at named points, prints a table, exits non-zero on any failure.
import { spawn } from "node:child_process"; import { createServer } from "node:http"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres"; import pg from "pg"; import { PostgresWorkflowRunStore } from "@future-agi/omega-core";
const has = (f) => process.argv.includes(f); const real = has("--real-model") ? "groq:openai/gpt-oss-120b" : undefined;
if (real && !process.env.GROQ_API_KEY) { console.error("--real-model needs GROQ_API_KEY in the environment"); process.exit(2); }

let db, url = process.env.DATABASE_URL;                       // set DATABASE_URL to use your own Postgres instead
if (!url) { const port = 55000 + Math.floor(Math.random() * 5000); db = new EmbeddedPostgres({ databaseDir: join(mkdtempSync(join(tmpdir(), "recovery-")), "data"), user: "lab", password: "lab", port, persistent: false, createPostgresUser: process.getuid?.() === 0, onLog() {}, onError() {} }); await db.initialise(); await db.start(); url = `postgresql://lab:lab@127.0.0.1:${port}/postgres`; }
const pool = new pg.Pool({ connectionString: url });
await pool.query(`CREATE TABLE IF NOT EXISTS case_actions(action_key text PRIMARY KEY, case_id text NOT NULL, kind text NOT NULL, target text NOT NULL, status text NOT NULL DEFAULT 'INTENDED' CHECK (status IN ('INTENDED','SENDING','CONFIRMED','UNKNOWN')), attempts int NOT NULL DEFAULT 0, provider_ref text UNIQUE, updated_at timestamptz DEFAULT now(), UNIQUE(kind, target));
  CREATE TABLE IF NOT EXISTS case_events(id bigserial PRIMARY KEY, case_id text NOT NULL, what text NOT NULL, detail jsonb, at timestamptz DEFAULT now())`);

// Let Omega create its tables ONCE, before any worker starts. Workers racing to create them on a new database can fail with "initialize failed".
await new PostgresWorkflowRunStore({ client: pool, connect: () => pool.connect() }).listByThread("setup", { limit: 1 });

// Simulated external provider: lives in THIS process with its own ledger, so killing a worker never rolls it back.
const RUN = Date.now().toString(36); const ledger = [], posts = {}, onCommit = new Map(), noKeys = new Set(), lookupDown = new Set(); const caseOf = (k) => k.split(":")[0];
const provider = createServer(async (q, s) => { let b = ""; for await (const c of q) b += c; const send = (o, code = 200) => { s.writeHead(code, { "content-type": "application/json" }); s.end(JSON.stringify(o)); };
  if (q.method === "POST") { const { key } = JSON.parse(b), c = caseOf(key); posts[c] = (posts[c] ?? 0) + 1; let r = noKeys.has(c) ? undefined : ledger.find((x) => x.key === key); if (!r) ledger.push(r = { key, ref: `R-${RUN}-${ledger.length + 1}`, status: "approved" }); const kill = onCommit.get(c); if (kill) { onCommit.delete(c); kill(); return; } return send(r); }
  const key = new URL(q.url, "http://x").searchParams.get("key"); if (lookupDown.has(caseOf(key))) return send({}, 503); send(ledger.find((x) => x.key === key) ?? {}); });
await new Promise((r) => provider.listen(0, "127.0.0.1", r)); const PROVIDER = `http://127.0.0.1:${provider.address().port}`;

const work = (c, { kill, mode, event, after, pause } = {}) => new Promise((res) => { let out = ""; const p = spawn(process.execPath, ["worker.mjs", c, ...(event ? ['{"settled":true}'] : [])], { cwd: import.meta.dirname, env: { ...process.env, NODE_NO_WARNINGS: "1", DATABASE_URL: url, PROVIDER, MODE: mode ?? "verify", KILL_AT: kill ?? "", REAL_MODEL: real ?? "", PAUSE: String(pause ?? 0) } });
  if (kill === "provider-committed") onCommit.set(c, () => p.kill("SIGKILL"));
  const t = after && setTimeout(() => p.kill("SIGKILL"), after); p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  p.on("exit", (code, sig) => { clearTimeout(t); const L = out.trim().split("\n"); res({ killed: sig === "SIGKILL", last: L.filter((l) => l.startsWith("@")).at(-1) ?? "@startup", end: L.at(-1), pid: p.pid }); }); });
const settle = (c) => ledger.filter((r) => caseOf(r.key) === c).map((r) => (r.status = "settled")).length;
const rows = [], missed = []; const report = async (c, name, kills, last, expect) => { const n = ledger.filter((r) => caseOf(r.key) === c).length; const a = (await pool.query("SELECT status, attempts FROM case_actions WHERE case_id=$1", [c])).rows[0]; const proof = (await pool.query("SELECT count(*)::int n FROM case_events WHERE case_id=$1 AND what='settlement_verified'", [c])).rows[0].n; const finished = last.end.includes('"succeeded"') && proof > 0; /* workflow ended AND the provider was seen to have settled */ rows.push({ "interrupted at": name, kills, "refund requests": posts[c] ?? 0, "refunds made": n, "case finished": finished, "as expected": expect({ n, finished, posts: posts[c] ?? 0, a }) }); if (!finished) rows.at(-1).end = last.end.slice(0, 160); };

async function named(name, killList, o = {}) { const c = `${o.id ?? name}-${Math.random().toString(36).slice(2, 7)}`; if (o.noKeys) noKeys.add(c); let kills = 0;
  for (const k of killList) { const inVerify = k === "during-verification"; if (inVerify) { await work(c); settle(c); } const r = await work(c, { kill: k, mode: o.mode, event: inVerify }); if (r.killed) kills++; else missed.push({ case: c, wanted: k, last: r.last, end: r.end.slice(0, 300) }); if (o.lookupDown) lookupDown.add(c); }
  const mid = await work(c, { mode: o.mode }); if (o.lookupDown) { const s = (await pool.query("SELECT status FROM case_actions WHERE case_id=$1", [c])).rows[0].status; o.sawUnknown = s === "UNKNOWN" && posts[c] === 1; lookupDown.delete(c); }
  settle(c); const last = mid.end.includes("succeeded") ? mid : await work(c, { mode: o.mode, event: true });
  await report(c, name, kills, last, o.expect ?? ((x) => kills === killList.length && x.n === 1 && x.finished)); }

const t0 = Date.now(); const jobs = []; const add = (...a) => jobs.push(() => named(...a));
if (has("--random")) { const N = 12, where = {}; for (let i = 0; i < N; i++) jobs.push(async () => { const c = `random-${i}-${Math.random().toString(36).slice(2, 7)}`; let kills = 0; for (const last of [false, false, true]) { const event = last && settle(c) > 0; /* the provider only announces refunds it has settled */
  const r = await work(c, { event, after: 1100 + Math.random() * 1700, pause: 120 }); if (r.killed) { kills++; where[r.last] = (where[r.last] ?? 0) + 1; } } await work(c); settle(c); const last = await work(c, { event: true }); await report(c, `random case ${i}`, kills, last, (x) => x.n === 1 && x.finished); }); globalThis.where = where; }
else if (real) { add("during-investigation", ["during-investigation"]); add("provider-committed", ["provider-committed"]); }
else { for (const p of ["during-investigation", "before-intent", "after-intent", "after-sending-mark", "provider-committed", "after-provider-reply", "after-result-recorded", "during-verification"]) for (let i = 0; i < 2; i++) add(p, [p]);
  add("provider-committed, then again in recovery", ["provider-committed", "after-lookup"], { id: "twice" });
  add("provider-committed, provider ignores keys", ["provider-committed"], { id: "nokeys", noKeys: true });
  const o = { id: "down", lookupDown: true, expect: (x) => o.sawUnknown && x.n === 1 && x.posts === 1 && x.finished }; add("provider-committed, lookup down on recovery", ["provider-committed"], o);
  add("CONTROL: provider-committed, blind retry", ["provider-committed"], { id: "control", mode: "blind", noKeys: true, expect: (x) => x.n === 2 }); }
await Promise.all([0, 1, 2, 3].slice(0, real ? 1 : 4).map(async () => { while (jobs.length) await jobs.shift()(); }));
rows.sort((a, b) => a["interrupted at"].localeCompare(b["interrupted at"], undefined, { numeric: true })); console.table(rows); if (globalThis.where) console.log("last point reached before each random kill:", globalThis.where);
if (missed.length) console.log("kills that did not happen:", missed); const bad = rows.filter((r) => !r["as expected"]); console.log(`${real ? `REAL MODEL ${real}` : "SCRIPTED MODEL (not an LLM)"} | node ${process.version} | ${rows.length} cases, ${rows.reduce((s, r) => s + r.kills, 0)} SIGKILLs, ${bad.length} unexpected | ${((Date.now() - t0) / 1000).toFixed(1)} s`);
writeFileSync(`result-${has("--random") ? "random" : real ? "real-model" : "scripted"}.json`, JSON.stringify({ at: new Date().toISOString(), model: real ?? "scripted", rows, where: globalThis.where }, null, 1));
provider.closeAllConnections(); provider.close(); await pool.end(); await db?.stop(); process.exit(bad.length ? 1 : 0);
