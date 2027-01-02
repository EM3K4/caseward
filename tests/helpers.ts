import { fork, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Options } from "../src/case/driver.ts";
import type { Policy } from "../src/case/policy.ts";
import { openClient, openPool, codeOf } from "../src/db/connect.ts";
import { prepareDatabase } from "../src/db/setup.ts";
import { programVersion, type Upgrade } from "../src/db/upgrades.ts";
import { createDispatcher, dispatchPool } from "../src/dispatch/dispatcher.ts";
import { paymentsClient } from "../src/dispatch/payments.ts";
import { courierClient } from "../src/providers/client.ts";
import { withLimits, type Limits } from "../src/run/limits.ts";
import { supervise, type Setup } from "../src/run/supervisor.ts";
import * as people from "../src/record/people.ts";

// The hosted check runs these same tests on the free hosted services: one shared database, few connections, and a tenth of a processor.
const hosted = process.env.TEST_HOSTED === "1"; export const patience = hosted ? 8 : 1;
/** Times in a test that the hosted services, much slower than a computer, must be given more of. */
export const slowly = (ms: number) => ms * patience;
export const moment = (ms: number) => new Promise((r) => setTimeout(r, ms * patience)); // spread to suit the speed of the machine
export const parallel = hosted ? 1 : 4;
/** Only for tests that need the database server's own administrator. The hosted login owns its database but isn't that. */
export const cannotRunHosted = hosted ? "needs a database administrator, which the hosted service doesn't give us" : false;
const TEMPORARY = "Temporary: created by CASEWARD's hosted check";

export const policy: Policy = {
  auto: { courier_trace: {} },
  rules: [
    { id: "trace-lost", when: ["trace_lost"], then: "refund" },
    { id: "code-used", when: ["otp_verified"], then: "human_review" },
    { id: "neighbour", when: ["left_with_someone", "customer_answered"], then: "refund" },
    { id: "ask-neighbour", when: ["left_with_someone"], then: "ask_customer", question: "The courier says they left it with someone. Did you check with them?" },
    { id: "wrong-address", when: ["address_mismatch"], then: "refund" },
    { id: "still-moving", when: ["not_delivered_yet"], then: "courier_trace" },
  ],
  follow_up: { remind_after_hours: 24, escalate_after_hours: 72, settle_within_hours: 72, confirm_within_hours: 168 },
};
export const wrongAddress = { status: "DELIVERED", address: "Rose Garden, 560043" };

// A failed test must not leave processes behind
const children = new Map<ChildProcess, string>(); // and the world each belongs to, as several run side by side
const track = <T extends ChildProcess>(child: T, owner = "") => { children.set(child, owner); child.once("exit", () => children.delete(child)); return child; };
process.on("exit", () => { for (const child of children.keys()) child.kill("SIGKILL"); });
process.once("SIGTERM", () => process.exit(143));

export type Kind = "simulated" | "simulated-keys-only" | "simulated-lookup-only" | "simulated-neither";
const token = "SYNTHETIC-PAYMENT-TOKEN";
/** The simulated provider, in one of the four kinds. Its books are its own: what it says it did is what the tests count. */
export async function startProvider(ledgerFile?: string, name: Kind = "simulated", ledgerUrl?: string) {
  const child = track(fork(fileURLToPath(new URL("../src/providers/simulated.ts", import.meta.url)), { execArgv: ["--no-warnings"], env: { PATH: process.env.PATH, PROVIDER_TOKEN: token, PROVIDER_NAME: name, ...(ledgerFile ? { LEDGER_FILE: ledgerFile } : {}), ...(ledgerUrl ? { LEDGER_URL: ledgerUrl } : {}) } }));
  const port = await new Promise<number>((r) => child.once("message", (m: any) => r(m.port)));
  const url = `http://127.0.0.1:${port}`;
  const control = async (path: string, body?: unknown): Promise<any> => (await fetch(`${url}/control/${path}`, { headers: { authorization: `Bearer ${token}` }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) })).json();
  const ledger = async (orderId: string) => (await control("ledger")).entries.filter((e: any) => e.orderId === orderId);
  return { url, child, name, token, courier: courierClient(url, 6_000 * patience), payments: paymentsClient(url, token, 2_000 * patience), control, mode: (m: object) => control("mode", m), ledger, stop: () => child.kill(),
    /** What really happened for one order: requests that arrived, and refunds made. */
    count: async (orderId: string) => ({ requests: (await control("ledger")).log.filter((r: any) => r.request.endsWith(`:${orderId}`)).length, refunds: (await ledger(orderId)).length }) };
}
export type Provider = Awaited<ReturnType<typeof startProvider>>;
type ForDispatcher = Partial<Omit<Parameters<typeof createDispatcher>[0], "provider" | "limits">> & { provider?: Provider; limits?: Partial<Limits> };

export async function world(custom: Partial<Policy> = {}, upgrades?: Upgrade[], kind?: Kind) {
  const server = process.env.TEST_DATABASE_URL;
  if (!server) throw new Error("run the tests with: npm test");
  const name = `caseward_test_${randomBytes(4).toString("hex")}`, at = new URL(server);
  const root = await openClient(server, "test");
  const clear = async (client: typeof root) => {
    // Only ever removes a record this check made and marked itself
    const found = (await client.query("SELECT obj_description(oid, 'pg_namespace') AS mark FROM pg_namespace WHERE nspname = 'caseward'")).rows[0];
    if (found && found.mark !== TEMPORARY) throw new Error("this database already holds a CASEWARD record that isn't a test, so the check won't touch it");
    if (found) await client.query("DROP SCHEMA caseward, omega CASCADE");
  };
  if (hosted) await clear(root); else { await root.query(`CREATE DATABASE ${name}`); at.pathname = `/${name}`; }
  const urls = await prepareDatabase(at.toString(), upgrades).catch(async (e) => { await root.end(); throw e; });
  if (hosted) await root.query(`COMMENT ON SCHEMA caseward IS '${TEMPORARY.replace("'", "''")}'`);
  await root.end();
  const admin = openPool(at.toString(), "test-admin", hosted ? 2 : 4), web = openPool(urls.web, "test-web", hosted ? 2 : 4), worker = openPool(urls.worker, "test-worker", hosted ? 4 : 8);
  admin.on("connect", (c) => { void c.query("SET search_path = caseward"); });
  const contents = { ...policy, ...custom };
  await admin.query(`INSERT INTO caseward.businesses VALUES ('b1', 'Shop One'), ('b2', 'Shop Two')`);
  await admin.query(`INSERT INTO caseward.users (id, display_name, role, business_id, business_role) VALUES
    ('cu1', 'Customer One', 'customer', NULL, NULL), ('cu2', 'Customer Two', 'customer', NULL, NULL), ('j', 'Judge', 'judge', NULL, NULL),
    ('m1', 'Manager One', 'business', 'b1', 'manager'), ('s1', 'Staff One', 'business', 'b1', 'staff'), ('m2', 'Manager Two', 'business', 'b2', 'manager')`);
  await people.publishPolicy(web, "m1", "b1", contents); await people.publishPolicy(web, "m2", "b2", contents);
  const provider = await startProvider(undefined, kind), options: Options = { courier: provider.courier, pollMs: 1, leaseMs: 1_000 };
  const asParent = openPool(urls.supervisor, "test", 1), asDispatcher = dispatchPool(urls.dispatcher, withLimits({ database: 10_000 * patience }));
  let orders = 0, turn: Promise<unknown> = Promise.resolve();
  const inHand = (id: string) => self.one("SELECT c.status, c.round, c.evidence_version, a.status AS action, o.held, o.news, o.tries FROM complaints c LEFT JOIN actions a ON a.complaint_id = c.id LEFT JOIN action_outbox o USING (action_key) WHERE c.id = $1 ORDER BY a.proposal_id DESC LIMIT 1", id);
  const self = {
    ...people, admin, web, worker, provider, options, workerUrl: urls.worker, supervisorUrl: urls.supervisor, dispatcherUrl: urls.dispatcher, adminUrl: at.toString(),
    one: async (sql: string, ...values: unknown[]) => (await admin.query(sql, values)).rows[0],
    rows: async (sql: string, ...values: unknown[]) => (await admin.query(sql, values)).rows,
    /** A new order with these courier scans, and an open complaint about it. */
    newCase: async (scans: unknown = wrongAddress, customer = "cu1", business = "b1") => {
      const orderId = `O-${++orders}`;
      await admin.query("INSERT INTO caseward.orders (id, business_id, customer_id, item, amount, currency, ship_to) VALUES ($1, $2, $3, 'Kettle', 1499, 'INR', 'Flat 4B, Rose Court, 560034')", [orderId, business, customer]);
      if (scans) await provider.control("scans", { orderId, scans });
      return { orderId, id: await people.openComplaint(web, customer, orderId, "It says delivered but I never got it") };
    },
    /** The worker's part only. A worker killed a moment ago can still hold its claim for a few milliseconds, so wait for that, as a real worker does. */
    work: async (id: string, extra: Partial<Options> = {}) => {
      const { handleCase } = await import("../src/case/driver.ts"); // loads Omega, so only when a test needs it
      for (const start = Date.now(); ; await new Promise((r) => setTimeout(r, 50))) {
        const late = Date.now() - start > 5_000 * patience;
        // While this program's own dispatcher briefly leads, the database turns a worker without a parent away
        const result = await handleCase(worker, id, { ...options, ...extra }).catch((e) => { if (codeOf(e) !== "CW003" || late) throw e; return "busy" as const; });
        if (result !== "busy" || late) return result;
      }
    },
    /** The dispatcher's part only: takes the lead, does what is due once, and hands the lead back. Says how much there was, or that someone else leads. */
    dispatch: async (o: ForDispatcher = {}): Promise<number | "someone else leads"> => {
      const mine = turn.then(async () => {
        const epoch = (await asParent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, 6_000 * patience])).rows[0].e;
        if (!epoch) return "someone else leads" as const;
        const { provider: p = self.provider, limits, ...rest } = o;
        // The dispatcher takes the 20 that have waited longest. Put this case first, so cases left by other tests can't crowd it out
        if (o.onlyCase) await admin.query("UPDATE caseward.action_outbox SET next_real = next_real - interval '1 day' WHERE complaint_id = $1 AND next_real <= now()", [o.onlyCase]);
        const d = createDispatcher({ pool: asDispatcher, epoch, leading: () => true, log: () => {}, provider: p.name, payments: p.payments, ...rest, limits: withLimits({ send: 2_000 * patience, permit: 2_000 * patience, settling: 0, retry: [0], ...limits }) });
        try { await d.begin(); return await d.tick(); } finally { await asParent.query("SELECT caseward.leave_lead($1)", [epoch]); }
      });
      turn = mine.catch(() => {}); return mine;
    },
    /** Worker and dispatcher take turns on this case until neither has anything to do. */
    run: async (id: string, extra: Partial<Options> = {}) => {
      for (let before = "", i = 0; ; i++) {
        const result = await self.work(id, extra); await self.dispatch({ onlyCase: id });
        const now = JSON.stringify(await inHand(id)); if (now === before || i === 20) return result; before = now;
      }
    },
    /** A dispatcher beside real worker processes that run without a parent. It leads only while something is due, because such workers may take cases only when nobody leads. */
    keepDispatching: () => {
      let on = true;
      const ended = (async () => { for (; on; await new Promise((r) => setTimeout(r, 50))) {
        const due = await self.one("SELECT EXISTS (SELECT 1 FROM action_outbox JOIN actions USING (action_key) WHERE next_real <= now() AND status IN ('INTENDED', 'UNKNOWN', 'CONFIRMED')) OR EXISTS (SELECT 1 FROM send_permits WHERE outcome IS NULL) AS yes").catch(() => undefined);
        if (due?.yes) await self.dispatch({ limits: { settling: 300 } }).catch(() => {});
      } })();
      return { stop: async () => { on = false; await ended; } };
    },
    status: async (id: string) => (await admin.query("SELECT status FROM caseward.complaints WHERE id = $1", [id])).rows[0].status as string,
    proposal: async (id: string) => (await admin.query("SELECT * FROM caseward.proposals WHERE complaint_id = $1 ORDER BY id DESC LIMIT 1", [id])).rows[0],
    action: async (id: string) => (await admin.query("SELECT * FROM caseward.actions WHERE complaint_id = $1 ORDER BY proposal_id DESC LIMIT 1", [id])).rows[0],
    approve: async (id: string, who = "m1") => people.decideProposal(web, who, (await self.proposal(id)).id, "approved", "Wrong address on the courier's record"),
    toCustomer: async (id: string) => (await admin.query("SELECT body FROM caseward.messages WHERE complaint_id = $1 AND audience = 'customer' ORDER BY id", [id])).rows.map((r) => r.body as string),
    needsAttention: async (id: string) => ((await worker.query("SELECT 1 FROM caseward.attention WHERE id = $1", [id])).rowCount ?? 0) > 0,
    evidenceVersion: async (id: string) => (await admin.query("SELECT evidence_version FROM caseward.complaints WHERE id = $1", [id])).rows[0].evidence_version as string,
    close: async () => { self.provider.child.kill("SIGKILL"); for (const [child, owner] of children) if ([urls.worker, urls.supervisor, self.adminUrl].includes(owner)) child.kill("SIGKILL"); await Promise.allSettled([admin.end(), web.end(), worker.end(), asParent.end(), asDispatcher.end()]); const c = await openClient(server, "test"); if (hosted) await clear(c); else await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await c.end(); },
  };
  return self;
}
export type World = Awaited<ReturnType<typeof world>>;

/** The code the database refused with, or "accepted". */
export const refusedWith = async (work: Promise<unknown>) => { try { await work; return "accepted"; } catch (error) { return codeOf(error) ?? (error as Error).message; } };

// Makes a worker report a different machine name, which is how Omega tells machines apart
const elsewhere = `data:text/javascript,${encodeURIComponent('import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; os.hostname = () => "another-machine"; syncBuiltinESMExports();')}`;

/** A real, separate worker process for one case. */
export function startWorker(w: { workerUrl: string; provider: { url: string } }, caseId: string | undefined, o: { killAt?: string; pauseAt?: string; pollMs?: number; otherMachine?: boolean; limits?: Partial<Limits> } = {}) {
  const child: ChildProcess = track(fork(fileURLToPath(new URL("../src/case/worker.ts", import.meta.url)), {
    silent: true, execArgv: ["--no-warnings", "--optimize-for-size", ...(o.otherMachine ? ["--import", elsewhere] : [])],
    env: { PATH: process.env.PATH, DATABASE_URL: w.workerUrl, COURIER_URL: w.provider.url, WORKER_POLL_MS: String(o.pollMs ?? 50), WORKER_TEST_LOG: "1", ...(o.limits ? { WORKER_LIMITS: JSON.stringify(o.limits) } : {}), ...(caseId ? { WORKER_ONLY_CASE: caseId } : {}), ...(o.killAt ? { WORKER_TEST_KILL_AT: o.killAt } : {}), ...(o.pauseAt ? { WORKER_TEST_PAUSE_AT: o.pauseAt } : {}) },
  }), w.workerUrl);
  let output = "";
  child.stdout!.on("data", (d) => { output += d; }); child.stderr!.on("data", (d) => { output += d; });
  const exited = new Promise<string>((r) => { const late = setTimeout(() => r("still running after 25 s"), 25_000 * patience); child.once("exit", (code, signal) => { clearTimeout(late); r(signal ?? String(code)); }); });
  return { child, exited, output: () => output, points: () => [...output.matchAll(/^@(.+)$/gm)].map((m) => m[1]!), stop: async () => { child.kill("SIGKILL"); await exited; } };
}
export async function until(what: string, check: () => Promise<unknown> | unknown, ms = 20_000 * patience) {
  for (const start = Date.now(); Date.now() - start < ms; await new Promise((r) => setTimeout(r, 40))) if (await check()) return;
  throw new Error(`waited ${ms / 1000} s, but never: ${what}`);
}

/** The contract's limits, scaled down so that a test takes seconds. Their order and proportions are what matter. */
export const quick: Partial<Limits> = Object.fromEntries(Object.entries({ startup: 25_000, heartbeat: 200, silence: 1_500, lease: 3_000, renew: 500, database: 1_000, send: 800, permit: 800, dispatch: 50, settling: 50, work: 2_500, grace: 600, check: 100, standby: 200, healthy: 60_000 }).map(([k, v]) => [k, v * patience]).concat([["retry", [100, 200, 300, 400]], ["restart", [50, 100, 200, 400]]] as any));

/** A supervisor inside the test program, with a real worker process. Change env and the next worker gets it. */
export function startSupervisor(w: { supervisorUrl: string; workerUrl: string; dispatcherUrl: string; provider: Provider }, o: Partial<Setup> & { env?: Record<string, string> } = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH!, DATABASE_URL: w.workerUrl, COURIER_URL: w.provider.url, WORKER_POLL_MS: "50", WORKER_TEST_LOG: "1", ...o.env };
  const log: string[] = []; let output = "";
  const s = supervise({ supervisorUrl: w.supervisorUrl, limits: quick, dispatch: { dispatcherUrl: w.dispatcherUrl, provider: w.provider.name, payments: paymentsClient(w.provider.url, token, quick.send) }, log: (line) => log.push(line), output: (text) => { output += text; }, ...o, workerEnv: env });
  return { ...s, env, log, output: () => output, points: () => [...output.matchAll(/^@(.+)$/gm)].map((m) => m[1]!), active: () => until(`an active worker; so far:\n${log.join("\n")}\n${output.slice(-600)}\n`, () => s.status().state === "ACTIVE", 30_000 * patience) };
}
/** The whole program, as `npm start` runs it: its own process, with its worker inside. */
export function startProgram(w: { adminUrl: string; provider: Provider }, o: { limits?: Partial<Limits>; flags?: string[] } = {}) {
  const child = track(fork(fileURLToPath(new URL("../src/run/start.ts", import.meta.url)), {
    silent: true, execArgv: o.flags ?? ["--no-warnings", "--optimize-for-size", "--disable-sigusr1"],
    env: { PATH: process.env.PATH, DATABASE_URL: w.adminUrl, PROVIDER_URL: w.provider.url, PROVIDER_TOKEN: w.provider.token, PROVIDER_NAME: w.provider.name, PORT: "0", WORKER_POLL_MS: "50", CASEWARD_LIMITS: JSON.stringify(o.limits ?? quick), NOT_FOR_THE_WORKER: "SYNTHETIC-SECRET" },
  }), w.adminUrl);
  let output = ""; child.stdout!.on("data", (d) => { output += d; }); child.stderr!.on("data", (d) => { output += d; });
  const exited = new Promise<string>((r) => child.once("exit", (code, signal) => r(signal ?? String(code))));
  const health = async () => { const url = /http:\S+/.exec(output)?.[0]; return url ? (await fetch(url, { signal: AbortSignal.timeout(2_000 * patience) })).json() as Promise<any> : undefined; };
  return { child, exited, output: () => output, health, active: () => until(`an active program; so far:\n${output}`, async () => (await health())?.work.state === "ACTIVE", 30_000 * patience) };
}
/** Whether a process exists and hasn't ended. */
export const alive = (pid: number) => { try { process.kill(pid, 0); return process.platform !== "linux" || !/\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };

/** The real dispatcher as a process of its own, leading by itself. It can be killed at a moment, paused there, or frozen solid. */
export function startDispatcher(w: { supervisorUrl: string; dispatcherUrl: string; provider: Provider }, o: { killAt?: string; pauseAt?: string; pastLastCheck?: boolean; limits?: Partial<Limits> } = {}) {
  const child = track(fork(fileURLToPath(new URL("fixtures/dispatcher.ts", import.meta.url)), { silent: true, execArgv: ["--no-warnings"],
    env: { PATH: process.env.PATH, SUPERVISOR_URL: w.supervisorUrl, DISPATCHER_URL: w.dispatcherUrl, PROVIDER_URL: w.provider.url, PROVIDER_TOKEN: w.provider.token, PROVIDER_NAME: w.provider.name, LIMITS: JSON.stringify({ ...quick, ...o.limits }), ...(o.killAt ? { KILL_AT: o.killAt } : {}), ...(o.pauseAt ? { PAUSE_AT: o.pauseAt } : {}), ...(o.pastLastCheck ? { PAST_LAST_CHECK: "1" } : {}) } }), w.supervisorUrl);
  let output = ""; child.stdout!.on("data", (d) => { output += d; }); child.stderr!.on("data", (d) => { output += d; });
  const exited = new Promise<string>((r) => child.once("exit", (code, signal) => r(signal ?? String(code))));
  return { child, exited, output: () => output, points: () => [...output.matchAll(/^@(.+)$/gm)].map((m) => m[1]!), stop: async () => { child.kill("SIGKILL"); await exited; } };
}

/** Dispatches once as the new leader, as soon as the old one's lead has run out. */
export async function leadAndDispatch(w: World, o: ForDispatcher = {}) { let n: Awaited<ReturnType<World["dispatch"]>> = 0; await until("the earlier lead to run out", async () => (n = await w.dispatch(o)) !== "someone else leads"); return n; }

/** Steps the kill tests share. */
export const steps = (w: () => World) => {
  const approved = async () => { const c = await w().newCase(); await w().run(c.id); await w().approve(c.id); return c; };
  const isAt = (id: string, status: string) => async () => (await w().status(id)) === status;
  const finish = async (c: { id: string; orderId: string }) => {
    const worker = startWorker(w(), c.id), dispatcher = w().keepDispatching();
    try {
      await until("a confirmed action", isAt(c.id, "FOLLOWING_UP"));
      await w().provider.control("settle", { orderId: c.orderId });
      await until("a verified outcome", isAt(c.id, "AWAITING_CUSTOMER"));
    } finally { await worker.stop(); await dispatcher.stop(); }
  };
  const exactlyOne = async (c: { id: string; orderId: string }) => {
    assert.equal((await w().provider.ledger(c.orderId)).length, 1, "the provider's ledger must hold one refund");
    const keys = (await w().rows("SELECT dedupe_key FROM messages WHERE complaint_id = $1", c.id)).map((m) => m.dedupe_key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal((await w().rows("SELECT 1 FROM messages WHERE complaint_id = $1 AND body LIKE '%as complete%'", c.id)).length, 1, "the customer is told once");
  };
  return { approved, isAt, finish, exactlyOne };
};
