// The real program on the hosted services, with its real limits, and a SIMULATED payment provider that has no protection against repeats.
// The provider keeps its books in its own table, so requests and refunds are counted the same way from every container.
// Container 1: ordinary refund; the program killed mid-refund; a dispatcher frozen after its permission while the real program takes over. It ends with one more frozen dispatcher.
// Container 2, a new deploy: takes over from that dispatcher in the other container. Only then is container 1 told to stop, and its last act is to wake the old dispatcher.
import { fork, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { codeOf, loginFor, openClient, openPool } from "../src/db/connect.ts";
import { prepareSimulator } from "../src/db/setup.ts";
import { programVersion } from "../src/db/upgrades.ts";
import * as people from "../src/record/people.ts";
import { living } from "../src/run/leftovers.ts";
import { history, watchMemory, watchRecord } from "./evidence.ts";
import { policy, wrongAddress } from "./helpers.ts";

const { DATABASE_URL, PORT = "10000", PATH, CHECK_REF = "local copy" } = process.env, url = DATABASE_URL!, began = Date.now(), TEMPORARY = "Temporary: created by CASEWARD's hosted check", kind = "simulated-neither", here = (process.env.RENDER_INSTANCE_ID ?? hostname()).slice(-12);
const say = (line: string) => console.log(`LIVE ${new Date().toISOString().slice(11, 23)} [${here}] ${line}`), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const memory = watchMemory();
const until = async (what: string, check: () => Promise<unknown>, ms = 300_000) => { for (const start = Date.now(); Date.now() - start < ms; await sleep(250)) if (await check().catch(() => false)) return Date.now() - start; throw new Error(`waited ${ms / 1000} s, but never: ${what}`); };
const admin = openPool(url, "live-check", 2), rows = async (sql: string, ...v: unknown[]) => (await admin.query(sql, v)).rows, one = async (sql: string, ...v: unknown[]) => (await rows(sql, ...v))[0], web = openPool(loginFor(url, "caseward_web").url, "live-check", 1);
const check = (ok: unknown, what: string) => { if (!ok) throw new Error(`NOT TRUE: ${what}`); };
const refused = (p: Promise<unknown>) => p.then(() => "accepted", (e) => codeOf(e) ?? "error");
let page = "working", server: ReturnType<typeof createServer> | undefined; const open = () => { server ??= createServer((_, r) => r.end(`${page}\n`)).listen(Number(PORT), "0.0.0.0"); };
const idle = (state: string) => { page = state; say(state); open(); return new Promise<never>(() => {}); };

// Only ever removes what an earlier check made and marked itself
const marks = async () => new Map((await rows("SELECT nspname, obj_description(oid, 'pg_namespace') AS mark FROM pg_namespace WHERE nspname IN ('caseward', 'sim_provider')")).map((r) => [r.nspname, r.mark]));
for (const [name, mark] of await marks()) if (mark !== TEMPORARY) await idle(`STOPPED: ${name} in this database isn't a test record. Nothing was touched`);
const load = process.env.CHECK_MODE === "load", version = CHECK_REF.slice(0, 7) + (load ? "load" : ""), stage = async () => ((await marks()).has("caseward") ? /^stage (\w+), code (\w+)/.exec((await one("SELECT obj_description('caseward.worker_runs'::regclass) AS s"))?.s ?? "") : null), remember = (s: string) => admin.query(`COMMENT ON TABLE caseward.worker_runs IS 'stage ${s}, code ${version}'`);
const at = await stage(), before = at?.[2] === version ? at[1]! : "";
if (["finished", "failed"].includes(before)) await idle(`LIVE CHECK ALREADY ENDED: ${before}`);
if (before === "running") { await remember("failed"); await idle("LIVE CHECK FAILED: the container was restarted in the middle of it"); }
if (before !== "ready") {
  open(); const turn = await openClient(url, "hosted-check"); say("waiting for any earlier check to stop"); while (!(await turn.query("SELECT pg_try_advisory_lock(hashtextextended('caseward:hosted-check', 0)) AS mine")).rows[0].mine) await sleep(2_000);
  for (const [name, mark] of await marks()) { if (mark !== TEMPORARY) throw new Error("this record isn't a test"); await turn.query(name === "caseward" ? "DROP SCHEMA caseward, omega CASCADE" : "DROP SCHEMA sim_provider CASCADE"); } await turn.end();
}
say(`code ${CHECK_REF}, container ${before === "ready" ? 2 : 1}`);

// The provider: its own process, its own login and its own table
const token = `SYNTHETIC-${Math.random().toString(36).slice(2)}`, books = await prepareSimulator(url); await admin.query(`COMMENT ON SCHEMA sim_provider IS '${TEMPORARY.replaceAll("'", "''")}'`);
const simulator = fork(join(import.meta.dirname, "../src/providers/simulated.ts"), { execArgv: ["--no-warnings", "--optimize-for-size"], env: { PATH, PROVIDER_TOKEN: token, PROVIDER_NAME: kind, LEDGER_URL: books } });
const provider = `http://127.0.0.1:${await new Promise<number>((r) => simulator.once("message", (m: any) => r(m.port)))}`;
const control = async (path: string, body?: unknown): Promise<any> => (await fetch(`${provider}/control/${path}`, { headers: { authorization: `Bearer ${token}` }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) })).json();
for (let n = 1; n <= (load ? 24 : 9); n++) await control("scans", { orderId: `LIVE-${n}`, scans: wrongAddress });
type Case = { id: string; orderId: string };
const count = async (c: Case) => { const l = await control("ledger"); return { requests: l.log.filter((r: any) => r.request.endsWith(`:${c.orderId}`)).length as number, refunds: l.entries.filter((e: any) => e.orderId === c.orderId).length as number }; };
const status = async (c: Case) => (await one("SELECT status FROM caseward.complaints WHERE id = $1", c.id)).status as string, action = (c: Case) => one("SELECT * FROM caseward.actions WHERE complaint_id = $1 ORDER BY proposal_id DESC LIMIT 1", c.id), isAt = (c: Case, s: string) => async () => (await status(c)) === s;
const tell = async (c: Case, when: string) => { const n = await count(c); say(`${c.orderId} | ${when} | requests ${n.requests}, refunds executed ${n.refunds} | action ${(await action(c))?.status}, case ${await status(c)}`); return n; };
const expect = async (c: Case, when: string, requests: number, refunds: number) => { const n = await tell(c, when); check(n.requests === requests && n.refunds === refunds, `${c.orderId} ${when}: expected ${requests} request(s) and ${refunds} refund(s)`); };

const root = join(import.meta.dirname, ".."), inside = String(Number(PORT) + 500); let app: ChildProcess | undefined, ending = false, sleeper: { child: ChildProcess; c: Case; ended: Promise<unknown> } | undefined;
const start = () => { app = spawn(process.execPath, ["--no-warnings", "--optimize-for-size", "--disable-sigusr1", "src/run/start.ts"], { cwd: root, stdio: "inherit", env: { PATH, DATABASE_URL: url, PROVIDER_URL: provider, PROVIDER_TOKEN: token, PROVIDER_NAME: kind, PORT: inside, HOST: "127.0.0.1" } }); };
const stopApp = async () => { const a = app; app = undefined; if (!a || a.exitCode !== null || a.signalCode) return; const gone = new Promise((r) => a.once("exit", r)); a.kill("SIGTERM"); await gone; };
const active = () => until("the program to lead and work", async () => (await (await fetch(`http://127.0.0.1:${inside}/health`, { signal: AbortSignal.timeout(5_000) })).json()).work.state === "ACTIVE");
const newCase = async (n: number): Promise<Case> => { const orderId = `LIVE-${n}`; await admin.query("INSERT INTO caseward.orders (id, business_id, customer_id, item, amount, currency, ship_to) VALUES ($1, 'b1', 'cu1', 'Kettle', 1499, 'INR', 'Flat 4B, Rose Court, 560034')", [orderId]); const c = { orderId, id: await people.openComplaint(web, "cu1", orderId, "It says delivered but I never got it") }; await until("a proposal", isAt(c, "AWAITING_APPROVAL")); return c; };
const approve = async (c: Case) => people.decideProposal(web, "m1", (await one("SELECT id FROM caseward.proposals WHERE complaint_id = $1 ORDER BY id DESC LIMIT 1", c.id)).id, "approved", "Wrong address on the courier's record");
const permits = async (c: Case) => { for (const p of await rows("SELECT p.* FROM caseward.send_permits p JOIN caseward.actions a USING (action_key) WHERE a.complaint_id = $1 ORDER BY p.id", c.id)) say(`${c.orderId} | permission ${p.id}: given under lead ${p.leader_epoch} to dispatcher ${p.holder.slice(0, 8)} at ${p.started_real.toISOString().slice(11, 23)}, ${p.outcome ?? "open"}${p.detail ? ` (${p.detail})` : ""}`); };
/** A manager who believes nothing was sent tries everything there is. Nothing may open the order again. */
const noWayBack = async (c: Case) => { const v = (await one("SELECT evidence_version AS v FROM caseward.complaints WHERE id = $1", c.id)).v, got: string[] = []; for (const choice of ["confirm_not_sent", "propose_refund", "propose_replacement"]) got.push(`${choice}: ${await refused(people.decideCase(web, "m1", c.id, v, choice, "I am sure nothing was sent"))}`); say(`${c.orderId} | the manager tries to send again: ${got.join(", ")}`); check(got.every((g) => !g.endsWith("accepted")), "no manager decision may allow another request"); };
const providerSays = async (c: Case, finding: "carried_out" | "not_carried_out" | "settled_directly", reference: string) => { await people.confirmWithProvider(web, "m1", (await action(c)).action_key, { finding, reference, toldBy: "Provider support", toldAt: new Date(), statement: "Looked up on request" }); };

const messages = (c: Case, audience: string) => rows("SELECT body FROM caseward.messages WHERE complaint_id = $1 AND audience = $2 ORDER BY id", c.id, audience).then((l) => l.map((r) => r.body as string));
const late = (c: Case) => rows("SELECT payload FROM caseward.evidence WHERE complaint_id = $1 AND source = 'late_answer'", c.id).then((l) => l.map((r) => r.payload));
/** Nobody may be told that the refund didn't happen while it may have. */
const nothingFalse = async (c: Case) => { for (const audience of ["staff", "customer"]) for (const body of await messages(c, audience)) check(!/did not go through|was not carried out|nothing (has been|was) (approved or )?sent|settle it with the provider directly/i.test(body), `no false assurance to ${audience}: ${body}`); };
/** What became of the answer of the old dispatcher, and what people were told. */
const handedIn = async (c: Case, answer: string, where: string) => {
  await until("the late answer to be kept as evidence", async () => (await late(c)).length === 1, 60_000); const [p] = await late(c); say(`${c.orderId} | late answer kept as evidence: ${p.answer}${p.ref ? ` ${p.ref}` : ""}, answered ${p.answered_at.slice(11, 23)}, received ${p.received_at.slice(11, 23)}, the record then said ${p.record_said}`);
  check(p.answer === answer && p.record_said === "NOT_EXECUTED", "it is what the old dispatcher heard"); const key = answer === "accepted" ? /disagree/ : /accounted for/; await until("the real worker to tell the business", async () => key.test((await messages(c, "staff")).at(-1)!), 120_000);
  say(`${c.orderId} | ${where}: the business was told: ${(await messages(c, "staff")).at(-1)}`); say(`${c.orderId} | the customer was told: ${(await messages(c, "customer")).at(-1)}`); await nothingFalse(c);
  if (answer === "never_left") check(/was never sent to the payment provider/.test((await messages(c, "customer")).at(-1)!) && (await people.viewCase(web, "m1", c.id))!.outcomeUncertain === false, "the customer knows that the first request was never sent");
  check((await action(c)).status === "NOT_EXECUTED", "the late answer itself changes no status"); check((await rows("SELECT 1 FROM caseward.send_permits p JOIN caseward.actions a USING (action_key) WHERE a.complaint_id = $1", c.id)).length === 1, "and gives no second permission");
  check(await refused(providerSays(c, "settled_directly", "BANK-1")) === "CW004", "paying directly without a fresh look is refused"); say(`${c.orderId} | recording a direct payment without a fresh look at the provider's records: refused`);
};
/** The manager looks again, and the record is put right. */
const putRight = async (c: Case) => { await providerSays(c, "carried_out", (await late(c))[0].ref); await until("the record to match", isAt(c, "AWAITING_CUSTOMER")); await expect(c, "the manager checked again and corrected the record", 1, 1); check((await action(c)).status === "SETTLED", "the record now matches the provider's books"); };

/** The real dispatcher in a process of its own, with the real limits, stopped at the instant after the database gave it permission to send. */
async function freeze(c: Case, worst: boolean, dies = false) {
  await stopApp(); await approve(c); // nobody leads now, so a lone worker may prepare the action. It can't send it
  const worker = spawn(process.execPath, ["--no-warnings", "--optimize-for-size", "src/case/worker.ts"], { cwd: root, stdio: "ignore", env: { PATH, DATABASE_URL: loginFor(url, "caseward_worker").url, COURIER_URL: provider, WORKER_ONLY_CASE: c.id } });
  await until("the action to be ready", async () => (await action(c))?.status === "INTENDED"); const gone = new Promise((r) => worker.once("exit", r)); worker.kill("SIGKILL"); await gone;
  const child = fork(join(root, "tests/fixtures/dispatcher.ts"), { silent: true, execArgv: ["--no-warnings", "--optimize-for-size"], env: { PATH, SUPERVISOR_URL: loginFor(url, "caseward_supervisor").url, DISPATCHER_URL: loginFor(url, "caseward_dispatcher").url, PROVIDER_URL: provider, PROVIDER_TOKEN: token, PROVIDER_NAME: kind, LIMITS: "{}", PAUSE_AT: "permitted", ...(worst ? { PAST_LAST_CHECK: "1" } : {}), ...(dies ? { KILL_AT: "answered" } : {}) } });
  let output = ""; for (const s of [child.stdout!, child.stderr!]) s.on("data", (d) => { output += d; for (const line of String(d).split("\n")) if (line.startsWith("! ")) say(`old dispatcher says: ${line.slice(2)}`); }); const ended = new Promise((r) => child.once("exit", r));
  await until("the old dispatcher to hold a permission", async () => /^@permitted$/m.test(output)); child.kill("SIGSTOP"); sleeper = { child, c, ended };
  say(`${c.orderId} | FROZEN: the old dispatcher holds a permission to send and has not sent (${worst ? "its last check is already behind it" : "its last check is still ahead"})`); await expect(c, "old dispatcher frozen", 0, 0); await permits(c);
}
const wake = async () => { const s = sleeper!; sleeper = undefined; s.child.kill("SIGCONT"); s.child.send("carry on"); say(`${s.c.orderId} | AWAKE: the old dispatcher carries on`); await Promise.race([s.ended, sleep(20_000)]); say(`${s.c.orderId} | the old dispatcher has ${s.child.exitCode !== null ? "ended by itself" : s.child.signalCode ? "died before it could report" : "NOT ended"}`); };
const takenOver = async (c: Case) => { await until("the replacement to lead and hand the case to a person", isAt(c, "HUMAN_REVIEW")); check((await action(c)).status === "UNKNOWN", "the outcome is UNKNOWN"); await expect(c, "the replacement has taken over", 0, 0); await noWayBack(c); await providerSays(c, "not_carried_out", `TICKET-${c.orderId}`); await until("the manager's record to be applied", async () => (await action(c)).status === "NOT_EXECUTED"); await expect(c, "the manager recorded that it didn't happen", 0, 0); await noWayBack(c); };

process.removeAllListeners("SIGTERM"); // the shared test helpers would end this program at once, before the old dispatcher is woken
process.on("SIGTERM", async () => {
  if (ending) process.exit(0); ending = true; say("the platform asked this container to stop");
  try { if (sleeper) { const c = sleeper.c; await wake(); await tell(c, "counted from the old container, after the old dispatcher woke"); await admin.query("INSERT INTO caseward.seen (kind, cid, note) VALUES ('woken', $1, $2)", [c.id, here]); } } catch (e) { say(`trouble while stopping: ${codeOf(e) ?? (e as Error).name}`); }
  await stopApp(); say(`stopped. Memory: ${memory()}`); process.exit(0);
});

/** A busy day: 24 complaints in three waves, people acting on them, a provider that stops answering, and the worker and the whole program killed on the way. */
async function busy() {
  const cases: Case[] = [], seen = new Map<string, string>(), asked = new Set<string>(); let working = true, acted = 0, views = 0;
  const people_ = (async () => { while (working) { for (const c of [...cases]) try {
    const s = await status(c); seen.set(c.orderId, s); await people.viewCase(web, acted++ % 2 ? "m1" : "cu1", c.id); views++;
    if (s === "AWAITING_APPROVAL") await approve(c); else if (s === "FOLLOWING_UP" && !asked.has(c.id)) { asked.add(c.id); await people.customerReply(web, "cu1", c.id, "Is there any news about my kettle?"); await control("settle", { orderId: c.orderId }); }
  } catch { /* it changed meanwhile: look again */ } await sleep(300); } })();
  const wave = async (from: number, name: string) => { await Promise.all(Array.from({ length: 8 }, async (_, i) => { const orderId = `LIVE-${from + i}`; await admin.query("INSERT INTO caseward.orders (id, business_id, customer_id, item, amount, currency, ship_to) VALUES ($1, 'b1', 'cu1', 'Kettle', 1499, 'INR', 'Flat 4B, Rose Court, 560034')", [orderId]); cases.push({ orderId, id: await people.openComplaint(web, "cu1", orderId, "It says delivered but I never got it") }); })); say(`${name}: ${cases.length} complaints open`); };
  const settled = async () => { for (const c of cases) if (!["FOLLOWING_UP", "AWAITING_CUSTOMER", "HUMAN_REVIEW"].includes(await status(c))) return false; return true; }, part = (name: string) => say(`MEMORY ${name}: ${memory(true)}`);
  part("before the work"); let began = Date.now(); await wave(1, "first wave"); await until("the first wave to be dealt with", settled, 1_500_000); part(`first wave, ${Math.round((Date.now() - began) / 1000)} s`);
  // Every break comes while work is under way, however fast or slow the computer is
  const books_ = async () => (await control("ledger")).requests as number, done = async () => { let n = 0; for (const c of cases) if (["FOLLOWING_UP", "AWAITING_CUSTOMER", "HUMAN_REVIEW"].includes(await status(c))) n++; return n; }, half = async (what: string) => { const n = cases.length - await done(); check(n > 0, `${what}: work was still under way`); say(`BROKE IT: ${what}, with ${n} complaints unfinished`); };
  began = Date.now(); await control("mode", { loseReply: true }); const sent = await books_(); await wave(9, "second wave"); await until("two requests whose replies are lost", async () => await books_() >= sent + 2); await control("mode", { loseReply: false });
  const [pid] = await living([(await one("SELECT token FROM caseward.worker_runs ORDER BY id DESC LIMIT 1")).token]); process.kill(pid!, "SIGKILL"); await half("two or more replies lost, and the worker killed");
  await until("the second wave to be dealt with", settled, 1_500_000); part(`second wave, its worker replaced, ${Math.round((Date.now() - began) / 1000)} s`);
  began = Date.now(); const then = await books_(); await wave(17, "third wave"); await until("the third wave to be under way", async () => await books_() > then); app!.kill("SIGKILL"); await half("the whole program killed"); await sleep(2_000); start(); await until("the third wave to be dealt with", settled, 1_500_000); part(`third wave, the program started again, ${Math.round((Date.now() - began) / 1000)} s`); working = false; await people_;
  const ends: Record<string, number> = {}; for (const c of cases) { const n = await count(c), key = `${await status(c)}, action ${(await action(c)).status}, ${n.requests} request(s), ${n.refunds} refund(s)`; ends[key] = (ends[key] ?? 0) + 1; check(n.requests <= 1 && n.refunds <= 1, `${c.orderId}: one request at most`); await nothingFalse(c); }
  for (const [k, n] of Object.entries(ends)) say(`${n} case(s): ${k}`); say((await history(admin)).at(-1)!); say(`${views} looks at cases by people during the work. Memory: ${memory()}`);
}

try {
  if (process.env.RENDER_EXTERNAL_URL) setInterval(() => void fetch(`${process.env.RENDER_EXTERNAL_URL}/health`).catch(() => {}), 300_000).unref();
  if (before !== "ready") {
    start(); await until("the database to be ready", async () => (await one("SELECT max(version) AS v FROM caseward.schema_version")).v === programVersion);
    await admin.query(`COMMENT ON SCHEMA caseward IS '${TEMPORARY.replaceAll("'", "''")}'`); await watchRecord(admin); await remember("running");
    await admin.query("INSERT INTO caseward.businesses VALUES ('b1', 'Shop One')"); await admin.query("INSERT INTO caseward.users (id, display_name, role, business_id, business_role) VALUES ('cu1', 'Customer One', 'customer', NULL, NULL), ('m1', 'Manager One', 'business', 'b1', 'manager')"); await people.publishPolicy(web, "m1", "b1", policy); await active(); say("the real program leads and works, with its real limits");

    const [pid] = await living([(await one("SELECT token FROM caseward.worker_runs ORDER BY id DESC LIMIT 1")).token]), env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean); say(`the real worker's environment has only: ${env.map((l) => l.split("=")[0]).join(", ")}`); check(!env.some((l) => l.includes(token) || l.includes(books) || /caseward_(dispatcher|supervisor|web)/.test(l)), "the worker holds no provider token and no other login");
    if (load) { open(); await busy(); await remember("finished"); await stopApp(); await idle("LOAD CHECK FINISHED, ALL PASSED"); }
    const a = await newCase(1); await approve(a); await until("a confirmed refund", isAt(a, "FOLLOWING_UP")); await expect(a, "ordinary refund", 1, 1);

    const b = await newCase(2); await control("mode", { replyAfterMs: 4_000 }); await approve(b); await until("the refund to happen", async () => (await count(b)).refunds === 1); app!.kill("SIGKILL"); say("LIVE-2 | BROKE IT: the whole program killed after the refund, before it heard back"); await sleep(4_500); await control("mode", { replyAfterMs: 0 }); start();
    await until("a person to have it", isAt(b, "HUMAN_REVIEW")); await expect(b, "started again", 1, 1); await noWayBack(b); await sleep(60_000); await expect(b, "a minute later", 1, 1); check((await action(b)).status === "UNKNOWN", "still UNKNOWN"); await permits(b);
    await providerSays(b, "carried_out", "PROVIDER-REF-2"); await until("the case to go on", isAt(b, "AWAITING_CUSTOMER")); await expect(b, "the provider confirmed it to the manager", 1, 1);

    for (const [n, worst] of [[3, false], [4, true]] as const) {
      const c = await newCase(n); await freeze(c, worst); start(); await takenOver(c); await wake(); await sleep(5_000); await expect(c, "the old dispatcher has woken up", worst ? 1 : 0, worst ? 1 : 0);
      await handedIn(c, worst ? "accepted" : "never_left", "same container"); await noWayBack(c); await sleep(15_000); await expect(c, "15 s later", worst ? 1 : 0, worst ? 1 : 0); await permits(c); if (worst) await putRight(c);
    }
    { // the gap that remains: the old dispatcher sends, and dies before it can report
      const c = await newCase(7); await freeze(c, true, true); start(); await takenOver(c); await wake(); await sleep(15_000); await expect(c, "the old dispatcher sent, and died before it could report", 1, 1); check((await late(c)).length === 0, "nobody heard its answer");
      const view = (await people.viewCase(web, "m1", c.id))!; check(view.outcomeUncertain === true && /provider's records/.test(view.beforePaying ?? ""), "the case is shown as uncertain, with a warning before paying directly"); await nothingFalse(c); say(`${c.orderId} | uncertain. The business was told: ${(await messages(c, "staff")).at(-1)}`); say(`${c.orderId} | the customer was told: ${(await messages(c, "customer")).at(-1)}`);
      check(await refused(providerSays(c, "settled_directly", "BANK-1")) === "CW004", "paying directly without a fresh look is refused"); await noWayBack(c); await permits(c);
    }
    const d = await newCase(5); await freeze(d, true); await remember("ready"); say(`Memory: ${memory()}`); page = "READY"; say("READY: waiting for a new deploy, whose container must take over from the frozen dispatcher in this one");
  } else {
    // This container doesn't answer the platform yet, so the old container, with the frozen dispatcher in it, is kept running
    const c: Case = { orderId: "LIVE-5", id: (await one("SELECT id FROM caseward.complaints WHERE order_id = 'LIVE-5'")).id }; await expect(c, "counted from the new container, before it starts", 0, 0); await permits(c);
    check(!(await one("SELECT 1 FROM caseward.seen WHERE kind = 'woken'")), "the old dispatcher is still frozen"); start(); await active(); await takenOver(c); await permits(c);
    open(); say("READY: this container now answers the platform, which will stop the old one"); await until("the old dispatcher to have been woken in the other container", async () => (await one("SELECT note FROM caseward.seen WHERE kind = 'woken'")), 900_000); const other = (await one("SELECT note FROM caseward.seen WHERE kind = 'woken'")).note; check(other !== here, "it ran in a different container");
    await expect(c, `the old dispatcher woke in container ${other}`, 1, 1); await handedIn(c, "accepted", `from container ${other}`); await noWayBack(c); await sleep(60_000); await expect(c, "a minute later", 1, 1); await permits(c); await putRight(c);
    const e = await newCase(6); await approve(e); await until("a confirmed refund", isAt(e, "FOLLOWING_UP")); await expect(e, "an ordinary refund afterwards", 1, 1);
    for (const line of await history(admin)) say(line); const l = await control("ledger"); say(`provider's books for the whole drill: ${l.requests} requests, ${l.entries.length} refunds, for 7 orders`); check(l.entries.length === new Set(l.entries.map((x: any) => x.orderId)).size, "no order was refunded twice"); check(l.requests === 6 && l.entries.length === 6, "6 requests and 6 refunds in all");
    say(`Memory: ${memory()}`); await remember("finished"); await stopApp(); await idle("LIVE CHECK FINISHED, ALL PASSED");
  }
} catch (error) { if (!ending) { say(`LIVE CHECK FAILED: ${(error as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "[url]")}`); await remember("failed").catch(() => {}); sleeper?.child.kill("SIGKILL"); await stopApp(); await idle("LIVE CHECK ENDED WITH A FAILURE"); } }
