// The real program on the hosted services, with its real limits. This launcher only starts it, as `npm start` would, watches, and breaks things on purpose.
// Start 1: its worker is killed, then its parent, each in the middle of a refund. Then the whole container ends, and the platform must bring it back.
// Start 2: the interrupted case must be finished with nobody's help. Start 3 is a new deploy, which overlaps with the old container.
import { fork, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { loginFor, openClient, openPool } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import * as people from "../src/record/people.ts";
import { living } from "../src/run/leftovers.ts";
import { policy, wrongAddress } from "./helpers.ts";

const { DATABASE_URL, PORT = "10000", PATH, CHECK_REF = "local copy" } = process.env, url = DATABASE_URL!, began = Date.now(), TEMPORARY = "Temporary: created by CASEWARD's hosted check";
const say = (line: string) => console.log(`LIVE ${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s  ${line}`), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const memory = () => { try { const [now, limit] = ["memory.peak", "memory.max"].map((f) => Math.round(Number(readFileSync(`/sys/fs/cgroup/${f}`, "utf8")) / 1048576)); return limit! <= 1024 ? `${now} of ${limit} MB at most, this launcher and the simulator included` : "not measurable here"; } catch { return "not measurable here"; } };
const until = async (what: string, check: () => Promise<unknown>, ms = 240_000) => { for (const start = Date.now(); Date.now() - start < ms; await sleep(250)) if (await check().catch(() => false)) return Date.now() - start; throw new Error(`waited ${ms / 1000} s, but never: ${what}`); };
const admin = openPool(url, "live-check", 2), one = async (sql: string, ...v: unknown[]) => (await admin.query(sql, v)).rows[0], web = openPool(loginFor(url, "caseward_web").url, "live-check", 1);
const idle = (state: string) => { say(state); createServer((_, r) => r.end(`${state}\n`)).listen(Number(PORT), "0.0.0.0"); return new Promise<never>(() => {}); };

let exists = (await one("SELECT to_regclass('caseward.complaints') IS NOT NULL AS yes")).yes;
if (exists && (await one("SELECT obj_description(oid, 'pg_namespace') AS mark FROM pg_namespace WHERE nspname = 'caseward'")).mark !== TEMPORARY) await idle("STOPPED: this database holds a CASEWARD record that isn't a test. Nothing was touched");
const state = async () => ((await one("SELECT obj_description('caseward.worker_runs'::regclass) AS s"))?.s ?? "") as string, remember = (s: string) => admin.query(`COMMENT ON TABLE caseward.worker_runs IS '${s}, code ${version}'`);
// A drill belongs to one version of the code. What an earlier version left counts as an earlier check.
const version = CHECK_REF.slice(0, 7), saved = exists ? await state() : "", before = saved.endsWith(`, code ${version}`) ? saved : "", boot = before ? Number(/start (\d+)/.exec(before)?.[1] ?? 0) + 1 : 1;
if (/finished|failed/.test(before)) await idle(`LIVE CHECK ALREADY ENDED: ${before}`);
if (!/^start \d+/.test(before)) {
  // An earlier test run may still be using this database, in the container this one replaces. Answer the platform, wait for that run to stop, then clear what it left.
  const waiting = createServer((_, r) => r.end("waiting for an earlier check to stop\n")).listen(Number(PORT), "0.0.0.0"), turn = await openClient(url, "hosted-check");
  say("waiting for any earlier check to stop"); while (!(await turn.query("SELECT pg_try_advisory_lock(hashtextextended('caseward:hosted-check', 0)) AS mine")).rows[0].mine) await sleep(2_000);
  const mark = (await turn.query("SELECT obj_description(oid, 'pg_namespace') AS mark FROM pg_namespace WHERE nspname = 'caseward'")).rows[0]?.mark;
  if (mark === TEMPORARY) { await turn.query("DROP SCHEMA caseward, omega CASCADE"); say("cleared the earlier check's temporary record"); } else if (mark !== undefined) throw new Error("this record isn't a test");
  exists = false; await turn.end(); waiting.closeAllConnections(); await new Promise((r) => waiting.close(r));
}
say(`start ${boot}, code ${CHECK_REF}, database version this program is made for: ${programVersion}`);

const simulator = fork(join(import.meta.dirname, "../src/providers/simulated.ts"), { execArgv: ["--no-warnings"], env: { PATH } });
const provider = `http://127.0.0.1:${await new Promise<number>((r) => simulator.once("message", (m: any) => r(m.port)))}`;
const control = async (path: string, body?: unknown): Promise<any> => (await fetch(`${provider}/control/${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {})).json();
// Each container has its own simulator, and either container may handle any case, so every simulator knows every parcel of this drill.
for (let n = 1; n <= 9; n++) await control("scans", { orderId: `LIVE-${n}`, scans: wrongAddress });

let app: ChildProcess, ending = false;
const start = () => { app = spawn(process.execPath, ["--no-warnings", "--optimize-for-size", "--disable-sigusr1", "src/run/start.ts"], { cwd: join(import.meta.dirname, ".."), stdio: "inherit", env: { PATH, DATABASE_URL: url, PROVIDER_URL: provider, PORT, HOST: "0.0.0.0" } }); };
const health = async () => (await (await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(5_000) })).json()).work;
const stopApp = () => new Promise<void>((r) => { if (app.exitCode !== null || app.signalCode) return r(); app.once("exit", (c, s) => { say(`the program ended with ${s ?? c}`); r(); }); app.kill("SIGTERM"); });
process.on("SIGTERM", async () => { if (ending) process.exit(0); ending = true; say("the platform asked this container to stop"); await stopApp(); say(`stopped cleanly. Memory: ${memory()}`); process.exit(0); });
const workerPid = async () => (await living([(await one("SELECT token FROM caseward.worker_runs ORDER BY id DESC LIMIT 1")).token]))[0];
const status = async (id: string) => (await one("SELECT status FROM caseward.complaints WHERE id = $1", id)).status as string, isAt = (id: string, s: string) => async () => (await status(id)) === s;
const open = async (n: number) => { const orderId = `LIVE-${n}`; await admin.query("INSERT INTO caseward.orders (id, business_id, customer_id, item, amount, currency, ship_to) VALUES ($1, 'b1', 'cu1', 'Kettle', 1499, 'INR', 'Flat 4B, Rose Court, 560034')", [orderId]); return { orderId, id: await people.openComplaint(web, "cu1", orderId, "It says delivered but I never got it") }; };
const approve = async (id: string) => people.decideProposal(web, "m1", (await one("SELECT id FROM caseward.proposals WHERE complaint_id = $1 ORDER BY id DESC LIMIT 1", id)).id, "approved", "Wrong address on the courier's record");
const refunds = async (orderId: string) => (await control("ledger")).entries.filter((e: any) => e.orderId === orderId).length;
const midRefund = async (n: number) => { const c = await open(n); await until("a proposal", isAt(c.id, "AWAITING_APPROVAL")); await control("mode", { replyAfterMs: 4_000 }); await approve(c.id); await until("the refund to happen", async () => (await refunds(c.orderId)) === 1); return c; };
const finish = async (c: { id: string; orderId: string }) => { await control("mode", { replyAfterMs: 0 }); await until("a confirmed refund", isAt(c.id, "FOLLOWING_UP")); await control("settle", { orderId: c.orderId }); await until("a verified outcome", isAt(c.id, "AWAITING_CUSTOMER")); const n = await refunds(c.orderId); if (n !== 1) throw new Error(`${n} refunds`); };
const report = async () => {
  for (const r of (await admin.query("SELECT id, leader_epoch, split_part(host, '/', 1) AS host, state, ended_why, round(extract(epoch FROM first_heartbeat_real - started_real)) AS start_s, to_char(started_real, 'HH24:MI:SS') AS a, to_char(ended_real, 'HH24:MI:SS') AS b FROM caseward.worker_runs ORDER BY id")).rows) say(`worker ${r.id}: leader ${r.leader_epoch} on ${r.host}, ${r.a} to ${r.b ?? "now"}, first heartbeat after ${r.start_s} s, ${r.ended_why ?? r.state}`);
  const overlaps = (await one("SELECT count(*)::int AS n FROM caseward.worker_runs a JOIN caseward.worker_runs b ON b.id > a.id AND b.started_real < coalesce(a.ended_real, 'infinity')")).n; say(`workers whose time overlapped: ${overlaps}`); if (overlaps) throw new Error("two workers at once");
};

try {
  start(); let last = ""; void (async () => { for (; !ending; await sleep(1_000)) { const s = (await health().catch(() => undefined))?.state ?? "no answer"; if (s !== last) say(`health page: ${last || "nothing yet"} -> ${s}`); last = s; } })();
  await until("the database to be ready", async () => (await one("SELECT max(version) AS v FROM caseward.schema_version")).v === programVersion);
  if (!exists) await admin.query(`COMMENT ON SCHEMA caseward IS '${TEMPORARY.replaceAll("'", "''")}'`);
  await remember(`start ${boot}`);
  if (process.env.RENDER_EXTERNAL_URL) setInterval(() => void fetch(`${process.env.RENDER_EXTERNAL_URL}/health`).catch(() => {}), 300_000).unref();
  if (boot === 1) {
    await admin.query("INSERT INTO caseward.businesses VALUES ('b1', 'Shop One')"); await admin.query("INSERT INTO caseward.users (id, display_name, role, business_id, business_role) VALUES ('cu1', 'Customer One', 'customer', NULL, NULL), ('m1', 'Manager One', 'business', 'b1', 'manager')"); await people.publishPolicy(web, "m1", "b1", policy);
    const a = await midRefund(1); process.kill((await workerPid())!, "SIGKILL"); say("BROKE IT: worker killed in the middle of a refund"); let t = Date.now(); await finish(a); say(`case 1 finished with one refund, ${((Date.now() - t) / 1000).toFixed(1)} s after the kill, with nobody's help`);
    const b = await midRefund(2), pid = (await workerPid())!; app!.kill("SIGKILL"); say("BROKE IT: parent killed in the middle of a refund"); t = Date.now(); await until("its worker to end too", async () => { try { process.kill(pid, 0); return false; } catch { return true; } }); say(`its worker ended by itself ${Date.now() - t} ms later`);
    start(); await finish(b); say(`case 2 finished with one refund, ${((Date.now() - t) / 1000).toFixed(1)} s after the parent was killed and started again`); await report(); say(`Memory: ${memory()}`);
    const c = await open(3); await until("work to begin", async () => (await status(c.id)) !== "OPEN"); say(`BREAKING IT: the whole container ends now, with case 3 at ${await status(c.id)}`); app!.kill("SIGKILL"); await sleep(300); process.exit(1);
  }
  if (boot === 2) {
    const id = (await one("SELECT id FROM caseward.complaints WHERE order_id = 'LIVE-3'")).id; await until("case 3 to reach the manager", isAt(id, "AWAITING_APPROVAL")); say(`the platform restarted the container, and case 3 went on to the manager ${((Date.now() - began) / 1000).toFixed(1)} s after it started, with nobody's help`);
    await approve(id); await finish({ id, orderId: "LIVE-3" }); say("case 3 finished with one refund"); await report(); say(`Memory: ${memory()}`); say("READY: waiting for a new deploy to overlap with this container");
  }
  const { at: arrived, other } = (await admin.query("SELECT clock_timestamp()::text AS at, (SELECT holder FROM caseward.runtime_leader WHERE until_real > clock_timestamp() AND epoch > 0) AS other")).rows[0];
  if (boot >= 3 && !other) {
    // Nobody else leads, so the old container was already gone. That proves nothing about an overlap: stay running, and let the next deploy try this step again.
    await remember(`start ${boot - 1}`); say("NO OVERLAP: the old container was already gone, so this step isn't counted"); await until("this container to lead", async () => (await health()).state === "ACTIVE", 600_000); say("READY: waiting for a new deploy to overlap with this container");
  } else if (boot >= 3) {
    say(`another container leads now: ${other}`);
    const c = await open(boot + 1); say("case opened while two containers may be running"); await until("this container to lead", async () => (await health()).state === "ACTIVE", 600_000); say("this container leads now");
    await until("a proposal", isAt(c.id, "AWAITING_APPROVAL")); await approve(c.id); await finish(c); say(`case ${boot + 1} finished with one refund`);
    const together = (await admin.query("SELECT round(extract(epoch FROM max(ended_real) - $1::timestamptz)::numeric, 1)::float AS s FROM caseward.worker_runs WHERE leader_epoch < (SELECT max(leader_epoch) FROM caseward.worker_runs)", [arrived])).rows[0].s;
    if (!(together > 0)) throw new Error("the two containers never worked at the same time"); say(`the old container's worker went on for ${together} s after this container arrived`);
    await report(); say(`Memory: ${memory()}`); await remember(`start ${boot} finished`); ending = true; await stopApp(); await idle("LIVE CHECK FINISHED, ALL PASSED");
  }
} catch (error) { say(`LIVE CHECK FAILED: ${(error as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "[url]")}`); await report().catch(() => {}); await remember(`start ${boot} failed`).catch(() => {}); ending = true; await stopApp(); await idle("LIVE CHECK ENDED WITH A FAILURE"); }
