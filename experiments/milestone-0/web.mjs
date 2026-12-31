// Stand-in web server: its own process, no AI or Future AGI keys. Reads and writes the shared database only.
import { createServer } from "node:http"; import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4, application_name: "caseward-web" }); pool.on("error", () => {});
const who = async () => (await pool.query("SELECT (SELECT system_identifier::text FROM pg_control_system()) id, pg_postmaster_start_time()::text started, pg_backend_pid() backend")).rows[0];
createServer(async (q, r) => { const send = (o, code = 200) => { r.writeHead(code, { "content-type": "application/json" }); r.end(JSON.stringify(o)); }; try {
  const u = new URL(q.url, "http://x"), id = u.searchParams.get("id");
  if (u.pathname === "/who") return send({ pid: process.pid, ...(await who()) });
  if (u.pathname === "/open" && q.method === "POST") { await pool.query("INSERT INTO case_events(case_id, what) VALUES($1,'opened_on_web')", [id]); return send({ ok: true }); }
  if (u.pathname === "/case") return send({ events: (await pool.query("SELECT what FROM case_events WHERE case_id=$1 ORDER BY id", [id])).rows.map((x) => x.what), action: (await pool.query("SELECT status, attempts FROM case_actions WHERE case_id=$1", [id])).rows[0] ?? null });
  if (u.pathname === "/count" && q.method === "POST") { for (let i = 0; i < 200; i++) await pool.query("UPDATE counter SET n = n + 1"); return send({ ok: true }); }
  send({}, 404); } catch (e) { send({ error: e.code ?? e.message }, 503); } }).listen(Number(process.env.PORT), "127.0.0.1", () => process.send?.("ready"));
