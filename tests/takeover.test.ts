// One parent taking over from another, the database going away, and records that contradict each other. Real programs and processes.
import assert from "node:assert/strict";
import { createServer, connect, type Socket } from "node:net";
import { describe, test, type TestContext } from "node:test";
import { living } from "../src/run/leftovers.ts";
import { history, watchRecord, watchWorkers } from "./evidence.ts";
import { alive, moment, parallel, quick, startProgram, startSupervisor, startWorker, steps, until, world, type World } from "./helpers.ts";

const runs = (w: World) => w.rows("SELECT * FROM worker_runs ORDER BY id");
const workerOf = async (w: World, run = -1) => (await living([(await runs(w)).at(run).token]))[0]!;
const hostedOnly = process.env.TEST_HOSTED === "1"; // locally, tests run side by side and would see each other's processes
const withWorld = async (check: (w: World, x: ReturnType<typeof steps>) => Promise<void>) => { const w = await world(); try { await check(w, steps(() => w)); } finally { await w.close(); } };
const settled = async (w: World, x: ReturnType<typeof steps>, c: { id: string; orderId: string }) => { await until("a confirmed action", x.isAt(c.id, "FOLLOWING_UP")); await w.provider.control("settle", { orderId: c.orderId }); await until("a verified outcome", x.isAt(c.id, "AWAITING_CUSTOMER")); await x.exactlyOne(c); };
/** A dispatcher that is waiting for the provider's reply. The refund has already happened. */
const midRefund = async (w: World, x: ReturnType<typeof steps>, replyAfterMs: number) => {
  const c = await w.newCase(); await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL")); await w.provider.mode({ replyAfterMs }); await w.approve(c.id);
  await until("the refund to happen", async () => (await w.provider.ledger(c.orderId)).length === 1); return c;
};
/** Shows the evidence behind a pass: who led, who owned each case, which processes ran, and what the provider was asked. */
const evidence = async (t: TestContext, w: World, watcher?: ReturnType<typeof watchWorkers>) => {
  const l = await w.provider.control("ledger"); t.diagnostic(`evidence: refund requests sent ${l.requests}, refunds executed ${l.entries.length} (both counted by the provider)`);
  for (const line of [...await history(w.admin), ...(watcher ? await watcher.lines(w.admin) : [])]) t.diagnostic(`evidence: ${line}`); return l as { requests: number; entries: unknown[] };
};
const noWindows = process.platform === "win32" ? "needs a way to freeze a process" : false;

describe("the parent dies", { concurrency: parallel }, () => {
  test("in the middle of a refund: its worker ends with it, and the next start finishes the work", async () => withWorld(async (w, x) => {
    const first = startProgram(w); await first.active(); const c = await midRefund(w, x, 60_000), worker = await workerOf(w);
    first.child.kill("SIGKILL"); await first.exited; await until("its worker to end too", () => !alive(worker)); await w.provider.mode({ replyAfterMs: 0 });
    const second = startProgram(w); await settled(w, x, c); assert.match(second.output(), /Found 1 earlier worker\(s\), [01] case\(s\) they held, 1 unfinished case\(s\), 1 unsettled action\(s\)/);
    const worker2 = await workerOf(w); second.child.kill("SIGTERM"); assert.equal(await second.exited, "0"); assert.equal(alive(worker2), false);
  }));
  test("and leaves a frozen worker behind: the next parent ends it before starting its own", { skip: noWindows }, async () => withWorld(async (w, x) => {
    const first = startProgram(w); await first.active(); const c = await midRefund(w, x, 60_000), frozen = await workerOf(w); process.kill(frozen, "SIGSTOP");
    first.child.kill("SIGKILL"); await first.exited; await moment(500); assert.equal(alive(frozen), true, "a frozen process can't end itself"); await w.provider.mode({ replyAfterMs: 0 });
    const second = startProgram(w); await until("a second worker to begin", async () => (await runs(w)).length === 2); assert.equal(alive(frozen), false); assert.match(second.output(), /ending 1 worker\(s\) left behind/);
    await settled(w, x, c); second.child.kill("SIGTERM"); await second.exited;
  }));
});

describe("several parents", { concurrency: parallel }, () => {
  test("three start together: one leads, one worker at a time, and another takes over when the leader stops", async (t) => withWorld(async (w, x) => {
    await watchRecord(w.admin); const watcher = watchWorkers();
    const all = [1, 2, 3].map(() => startSupervisor(w)), leaders = () => all.filter((s) => s.epoch() !== undefined);
    try {
      const cases = await Promise.all([w.newCase(), w.newCase(), w.newCase()]); await until("a leader at work", () => all.some((s) => s.status().state === "ACTIVE")); assert.equal(leaders().length, 1);
      await until("a proposal", x.isAt(cases[0]!.id, "AWAITING_APPROVAL")); const old = leaders()[0]!, pid = old.workerPid()!; await old.stop(); assert.equal(alive(pid), false);
      await until("another leader at work", () => leaders().length === 1 && leaders()[0]!.status().state === "ACTIVE"); assert.equal(all.filter((s) => s.workerPid()).length, 1);
      for (const c of cases) { await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL")); await w.approve(c.id); } await Promise.all(cases.map((c) => settled(w, x, c)));
      const r = await runs(w); assert.equal(r.length, 2); assert.ok(r[0].ended_real <= r[1].started_real); assert.ok(BigInt(r[1].leader_epoch) > BigInt(r[0].leader_epoch));
      await evidence(t, w, hostedOnly ? watcher : undefined);
    } finally { watcher.stop(); await Promise.all(all.map((s) => s.stop())); }
  }));
  test("a parent and worker on another machine freeze, are replaced, and wake up: they stop, and change nothing but to hand in one late answer", { skip: noWindows }, async (t) => withWorld(async (w, x) => {
    await watchRecord(w.admin); const watcher = watchWorkers();
    const old = startProgram(w); await old.active(); const c = await midRefund(w, x, 1_000), worker = await workerOf(w);
    process.kill(worker, "SIGSTOP"); old.child.kill("SIGSTOP"); const frozenAt = Date.now(); await w.provider.mode({ replyAfterMs: 0 });
    const next = startSupervisor(w, { findLeftovers: async () => [] }); // another machine can't see that process
    try {
      await until("the next parent to lead", () => next.epoch() !== undefined); assert.ok(Date.now() - frozenAt >= quick.lease! * 0.5, "not before the lead ran out"); assert.equal(alive(worker), true);
      await until("it to finish the action", x.isAt(c.id, "FOLLOWING_UP")); await until("a quiet moment", async () => next.status().worker?.stage === "waiting for work");
      const saved = () => w.one("SELECT (SELECT count(*) FROM complaint_events) AS e, (SELECT count(*) FROM evidence) AS v, (SELECT count(*) FROM messages) AS m, (SELECT max(evidence_version) FROM complaints) AS version, (SELECT jsonb_agg(to_jsonb(a)) FROM actions a) AS a"), before = await saved();
      process.kill(worker, "SIGCONT"); old.child.kill("SIGCONT"); await until("the old worker to stop itself", () => !alive(worker));
      await until("the old parent to stand by", async () => (await old.health())?.work.state === "STANDBY"); assert.deepEqual(await saved(), { ...before, e: String(Number(before.e) + 1), v: String(Number(before.v) + 1) }); assert.equal((await w.rows("SELECT 1 FROM evidence WHERE source = 'late_answer'")).length, 1, "what the old dispatcher heard, as evidence"); assert.equal(next.status().state, "ACTIVE", "the new worker isn't disturbed");
      await settled(w, x, c); assert.equal((await runs(w)).filter((r) => !r.ended_real).length, 1);
      await evidence(t, w, hostedOnly ? watcher : undefined);
    } finally { watcher.stop(); await next.stop(); old.child.kill("SIGTERM"); await old.exited; }
  }));
});

/** Stands between CASEWARD and its database, so the connection can be cut, or go silent, without touching the database. */
async function wire(target: string) {
  const to = new URL(target), pairs = new Set<Socket>(); let mode: "open" | "cut" | "silent" = "open";
  const server = createServer((a) => {
    if (mode === "cut") return void a.destroy();
    const b = connect(Number(to.port || 5432), to.hostname);
    for (const [from, into] of [[a, b], [b, a]] as const) { pairs.add(from); from.on("data", (d) => { if (mode === "open") into.write(d); }); from.on("error", () => {}); from.on("close", () => { pairs.delete(from); into.destroy(); }); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { through: (url: string) => { const u = new URL(url); u.hostname = "127.0.0.1"; u.port = String((server.address() as any).port); return u.toString(); },
    set: (m: typeof mode) => { mode = m; if (m !== "silent") for (const s of pairs) s.destroy(); }, close: () => { for (const s of pairs) s.destroy(); server.close(); } };
}
describe("the database goes away", { concurrency: parallel, skip: process.env.TEST_HOSTED === "1" ? "these cut a plain connection to a local database; the hosted database's encrypted connection can't pass through the test's stand-in" : false }, () => {
  for (const how of ["cut", "silent"] as const) test(`for longer than a lease (${how}): work stops, and starts again with nobody's help when it returns`, async () => withWorld(async (w, x) => {
    const line = await wire(w.supervisorUrl), s = startSupervisor({ provider: w.provider, supervisorUrl: line.through(w.supervisorUrl), dispatcherUrl: line.through(w.dispatcherUrl), workerUrl: line.through(w.workerUrl) });
    try {
      const c = await midRefund(w, x, 60_000), pid = s.workerPid()!, epoch = s.epoch(), sent = (await w.provider.control("ledger")).requests; const other = await w.newCase(); line.set(how); const away = Date.now();
      await until("the worker to stop", () => !alive(pid)); assert.ok(Date.now() - away < quick.lease! + 1_500, "about when its lead ran out"); await w.provider.mode({ replyAfterMs: 0 });
      await moment(1_500); assert.equal(s.workerPid(), undefined); assert.equal((await w.provider.control("ledger")).requests, sent, "nothing is sent while the database is away"); assert.equal(await w.status(other.id), "OPEN");
      line.set("open"); await settled(w, x, c); await until("the other case", x.isAt(other.id, "AWAITING_APPROVAL")); assert.ok(BigInt(s.epoch()!) > BigInt(epoch!));
    } finally { await s.stop(); line.close(); }
  }));
  test("for a moment: the same parent and worker carry on", async () => withWorld(async (w, x) => {
    const line = await wire(w.supervisorUrl), s = startSupervisor({ provider: w.provider, supervisorUrl: line.through(w.supervisorUrl), dispatcherUrl: line.through(w.dispatcherUrl), workerUrl: line.through(w.workerUrl) });
    try {
      await s.active(); const pid = s.workerPid(), epoch = s.epoch(); line.set("cut"); await moment(700); const c = await w.newCase(); line.set("open");
      await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL")); assert.deepEqual([s.workerPid(), s.epoch(), (await runs(w)).length], [pid, epoch, 1]);
    } finally { await s.stop(); line.close(); }
  }));
});

test("records left incomplete or contradicting each other are put right at the next start, with one refund each", async () => withWorld(async (w, x) => {
  const thread = "(SELECT id FROM omega.omega_workflow_runs WHERE record->'metadata'->>'threadId' LIKE $1 || ':remedy:%')", run = "UPDATE omega.omega_workflow_runs SET", where = "WHERE record->'metadata'->>'threadId' LIKE $1 || ':remedy:%'";
  const damage: Record<string, [string, ...string[]]> = {
    "Omega's checkpoints are missing": ["before-result-taken", `DELETE FROM omega.omega_workflow_runs_checkpoints WHERE run_id IN ${thread}`],
    "Omega's whole run is missing": ["before-result-taken", `DELETE FROM omega.omega_workflow_runs_checkpoints WHERE run_id IN ${thread}`, `DELETE FROM omega.omega_workflow_runs ${where}`],
    "Omega says waiting, but the result was never taken in": ["before-result-taken", `${run} status = 'waiting', record = jsonb_set(record, '{status}', '"waiting"') ${where}`],
    "Omega says finished, but the result was never taken in": ["before-result-taken", `${run} status = 'completed', record = jsonb_set(record, '{status}', '"completed"') ${where}`],
    "Omega says failed, but the refund happened": ["after-result-recorded", `${run} status = 'failed', record = jsonb_set(record, '{status}', '"failed"') ${where}`],
    "a checkpoint was only half written": ["before-result-taken", `UPDATE omega.omega_workflow_runs_checkpoints SET payload = '{}' WHERE run_id IN ${thread}`],
  };
  const dispatcher = w.keepDispatching(), cases = []; for (const [name, [killAt, ...sql]] of Object.entries(damage)) {
    const c = await x.approved(); assert.equal(await startWorker(w, c.id, { killAt }).exited, "SIGKILL"); let touched = 0;
    for (const q of sql) touched += (await w.admin.query(q, [c.id])).rowCount ?? 0; assert.ok(touched > 0, `${name}: nothing was damaged`); cases.push({ ...c, name });
  }
  await dispatcher.stop(); const s = startSupervisor(w); try { for (const c of cases) await settled(w, x, c).catch((e) => { throw new Error(`${c.name}: ${e.message}\n${s.log.join("\n")}`); }); } finally { await s.stop(); }
}));

test("the health page says only whether the parent can serve: a waiting customer, a hung worker or a missing database isn't a reason to restart it", { skip: noWindows }, async () => withWorld(async (w, x) => {
  const p = startProgram(w, { limits: { ...quick, silence: 60_000 } });
  try {
    await until("the page before any work can start", async () => (await p.health())?.serving === true); await p.active(); const c = await w.newCase(); await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL"));
    process.kill(await workerOf(w), "SIGSTOP"); await moment(1_000); const h = await p.health(); assert.equal(h.serving, true); assert.ok(h.work.worker.heartbeatSecondsAgo >= 1);
    assert.doesNotMatch(JSON.stringify(h) + p.output(), new RegExp(`${c.id}|${new URL(w.adminUrl).password}@|postgres(ql)?://|SYNTHETIC-SECRET`), "it reveals no case and no login");
    const nowhere = startProgram({ ...w, adminUrl: "postgresql://nobody:nothing@127.0.0.1:1/none" });
    try { await until("a failed attempt", () => /could not be prepared/.test(nowhere.output())); const n = await nowhere.health(); assert.deepEqual([n.serving, n.work.state], [true, "PREPARING"]); assert.doesNotMatch(nowhere.output(), /nothing@/); } finally { nowhere.child.kill("SIGKILL"); }
  } finally { p.child.kill("SIGTERM"); assert.equal(await p.exited, "0"); }
}));
