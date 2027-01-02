// A real supervisor and real worker processes. The limits are the contract's, scaled down; tests/watch.test.ts checks the real numbers.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { prepareDatabase } from "../src/db/setup.ts";
import { loadUpgrades, upgradeFrom } from "../src/db/upgrades.ts";
import { workerFlags } from "../src/run/supervisor.ts";
import { alive, cannotRunHosted, moment, parallel, quick, refusedWith, startSupervisor, steps, until, world, type World } from "./helpers.ts";

type Supervisor = ReturnType<typeof startSupervisor>;
const using = async (o: Parameters<typeof startSupervisor>[1], check: (w: World, s: Supervisor, x: ReturnType<typeof steps>) => Promise<void>) => {
  const w = await world(); const s = startSupervisor(w, o);
  try { await check(w, s, steps(() => w)); } catch (error) { console.error(s.log.join("\n")); throw error; } finally { await s.stop(); await w.close(); }
};
const runs = (w: World) => w.rows("SELECT * FROM worker_runs ORDER BY id");
/** Every worker had been recorded as ended before the next began. The supervisor records that only after its process has gone. */
const neverTwo = async (w: World) => { const r = await runs(w); for (let i = 1; i < r.length; i++) assert.ok(r[i - 1].ended_real && r[i - 1].ended_real <= r[i].started_real, `worker ${r[i].id} began before ${r[i - 1].id} had ended`); return r; };
const settled = async (w: World, x: ReturnType<typeof steps>, c: { id: string; orderId: string }) => {
  await until("a confirmed action", x.isAt(c.id, "FOLLOWING_UP")); await w.provider.control("settle", { orderId: c.orderId }); await until("a verified outcome", x.isAt(c.id, "AWAITING_CUSTOMER")); await x.exactlyOne(c);
};
const slowly = (ms: number) => ["--import", `data:text/javascript,await new Promise((r) => setTimeout(r, ${ms}))`];

describe("a worker that fails", { concurrency: parallel }, () => {
  for (const at of ["courier-read", "before-result-taken", "after-result-recorded"]) test(`it dies at ${at}: replaced with nobody's help, and the case is finished with one refund`, async (t: TestContext) => using({ env: { WORKER_TEST_KILL_AT: at } }, async (w, s, x) => {
    const c = await w.newCase();
    if (at !== "courier-read") { await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL")); await w.approve(c.id); }
    await until("the worker to die", () => s.log.some((l) => /ended by SIGKILL/.test(l))); const died = Date.now(); delete s.env.WORKER_TEST_KILL_AT;
    if (at === "courier-read") { await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL")); await w.approve(c.id); }
    await settled(w, x, c); t.diagnostic(`finished ${Date.now() - died} ms after the worker died`);
    assert.ok((await neverTwo(w)).length >= 2);
    assert.equal((await w.rows("SELECT 1 FROM complaint_events WHERE complaint_id = $1 AND what = 'worker_lost'", c.id)).length, 1, "the record says a worker was lost");
  }));

  test("it keeps its heartbeat but hangs in the middle of an action: noticed, ended by force, replaced", async () => using({ env: { WORKER_TEST_PAUSE_AT: "before-result-taken" } }, async (w, s, x) => {
    const c = await w.newCase(); await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL")); await w.approve(c.id);
    await until("the worker to hang", () => s.points().at(-1) === "before-result-taken"); const hung = s.workerPid()!, since = Date.now(); delete s.env.WORKER_TEST_PAUSE_AT;
    let last: any; await until("the stall to be noticed", async () => { last = (await runs(w))[0]; return s.log.some((l) => /STALLED/.test(l)); });
    assert.ok(Date.now() - since >= quick.work! * 0.8, "not before its time was up"); assert.ok(last.heartbeat_real - last.progress_real > quick.work! * 0.6, "it was still sending heartbeats long after its last progress");
    await until("a new worker", () => s.workerPid() !== undefined && s.workerPid() !== hung); assert.equal(alive(hung), false);
    await settled(w, x, c); const r = await neverTwo(w); assert.match(r[0].ended_why, /STALLED at "working on a case".*SIGKILL/);
  }));

  test("it starts well, then goes silent: ended by force and replaced", { skip: process.platform === "win32" }, async () => using({}, async (w, s, x) => {
    await s.active(); const frozen = s.workerPid()!, since = Date.now(); process.kill(frozen, "SIGSTOP"); const c = await w.newCase();
    await until("the silence to be noticed", () => s.log.some((l) => /UNRESPONSIVE/.test(l))); const took = Date.now() - since;
    assert.ok(took >= quick.silence! * 0.8 && took < quick.startup!, `noticed after ${took} ms: the ordinary limit, not the one for starting`);
    await until("a proposal from a new worker", x.isAt(c.id, "AWAITING_APPROVAL")); assert.equal(alive(frozen), false); await neverTwo(w);
  }));

  test("a slow start within the limit is left alone, though it is silent for longer than a working worker may be", async () => using({ flags: [...workerFlags, ...slowly(quick.silence! * 1.5)] }, async (w, s) => {
    await s.active(); await until("its first heartbeat on record", async () => (await runs(w))[0].first_heartbeat_real); // the parent hears it directly, so it may know before the database does
    const [run] = await runs(w); assert.ok(run.first_heartbeat_real - run.started_real > quick.silence! * 1.5); assert.equal((await runs(w)).length, 1); assert.equal(run.progress_real, null, "starting isn't progress");
  }));

  test("a start over the limit is ended, and each new attempt has the same limit, not more", async () => using({ limits: { ...quick, startup: 1_500, restart: [50] }, flags: [...workerFlags, ...slowly(60_000)] }, async (w, s) => {
    const c = await w.newCase(); await until("three attempts", async () => (await runs(w)).filter((r) => r.ended_real).length >= 3);
    for (const r of (await neverTwo(w)).filter((x) => x.ended_real).slice(0, 3)) { assert.match(r.ended_why, /TOO SLOW TO START/); assert.equal(r.first_heartbeat_real, null); const took = r.ended_real - r.started_real; assert.ok(took >= 1_400 && took < 1_500 + quick.grace! + 2_000, `ended after ${took} ms`); }
    assert.equal(await w.status(c.id), "OPEN"); assert.equal((await w.toCustomer(c.id)).length, 0, "nothing is claimed that hasn't happened");
  }));

  test("a case that breaks every worker reaches a person after five, and other cases carry on", async (t: TestContext) => using({ env: { WORKER_TEST_KILL_AT: "during-investigation" } }, async (w, s, x) => {
    const waiting = await w.newCase(); await until("a person", x.isAt(waiting.id, "HUMAN_REVIEW"), 60_000);
    const lost = (await w.rows("SELECT detail FROM complaint_events WHERE complaint_id = $1 AND what = 'worker_lost' ORDER BY id", waiting.id)).map((e) => e.detail.failures); assert.deepEqual(lost, [1, 2, 3, 4, 5]);
    const waits = s.log.flatMap((l) => /Replacing it in (\d+) ms/.exec(l)?.[1] ?? []).map(Number); t.diagnostic(`waits before each replacement: ${waits.join(", ")} ms`); assert.ok(waits[3]! > waits[0]! * 2);
    delete s.env.WORKER_TEST_KILL_AT; const next = await w.newCase(); await until("the next case", x.isAt(next.id, "AWAITING_APPROVAL")); await neverTwo(w);
  }));
});

describe("stopping and versions", { concurrency: parallel }, () => {
  for (const hung of [false, true]) test(`stopping the parent ends its worker${hung ? ", even one that hangs" : ""}, and nothing is left behind`, async () => {
    const w = await world(), s = startSupervisor(w, { env: hung ? { WORKER_TEST_PAUSE_AT: "courier-read" } : {}, limits: { ...quick, work: 60_000 } }), { isAt } = steps(() => w);
    try {
      const c = await w.newCase(); await (hung ? until("the worker to hang", () => s.points().at(-1) === "courier-read") : until("a proposal", isAt(c.id, "AWAITING_APPROVAL")));
      const pid = s.workerPid()!; await s.stop(); assert.equal(alive(pid), false); assert.equal(s.status().state, "STOPPED");
      const r = await runs(w); assert.equal(r.length, 1); assert.match(r[0].ended_why, hung ? /SIGKILL/ : /code 0/);
      assert.equal((await w.one("SELECT until_real = '-infinity' AS free FROM runtime_leader")).free, true, "another parent can lead at once");
      if (hung) { const next = startSupervisor(w); try { await until("the next parent finishes the step", isAt(c.id, "AWAITING_APPROVAL")); } finally { await next.stop(); } }
    } finally { await s.stop(); await w.close(); }
  });

  for (const first of ["the parent", "the worker"]) test(`the database moves to a newer version, and ${first} ends first: the old program stops working, stays up, and changes nothing but to let go of its case`, async () => using({ env: { WORKER_TEST_PAUSE_AT: "courier-read" }, limits: { ...quick, work: 60_000 } }, async (w, s) => {
    const c = await w.newCase(), later = [...loadUpgrades(), upgradeFrom(loadUpgrades().length + 2, "made-up", "ALTER TABLE complaints ADD COLUMN made_up int")];
    await until("the worker to be busy", () => s.points().at(-1) === "courier-read"); const pid = s.workerPid()!;
    await prepareDatabase(w.adminUrl, later); const record = () => w.one("SELECT (SELECT to_jsonb(x) - ARRAY['owner_epoch', 'owner_run', 'owner_until', 'owner_locked', 'next_try_real'] FROM complaints x WHERE id = $1) AS c, (SELECT count(*) FROM evidence WHERE complaint_id = $1) AS v", c.id), before = await record();
    if (first === "the worker") process.kill(pid, "SIGKILL"); // its parent still leads for a moment, and may free the case that worker held
    await until("the parent to notice", () => s.status().state === "WRONG_VERSION"); assert.equal(alive(pid), false);
    const count = (await runs(w)).length; await w.newCase(wrongAddressAgain); await moment(1_000);
    assert.equal(s.status().state, "WRONG_VERSION"); assert.equal(s.workerPid(), undefined); assert.equal((await runs(w)).length, count, "no new worker"); assert.deepEqual((await record()).c, before.c); assert.equal((await record()).v, before.v);
    assert.match(await refusedWith(w.worker.query("SELECT caseward.take_case($1, $2, NULL, 30000)", [c.id, later.length])), /CW005/);
  }));
});
const wrongAddressAgain = { status: "DELIVERED", address: "Rose Garden, 560043" };

describe("what each login may do", { skip: cannotRunHosted }, () => {
  test("the supervisor's login sees no complaint, the worker's can't supervise, and only the leader may act", async () => {
    const w = await world(), { openPool } = await import("../src/db/connect.ts"), boss = openPool(w.supervisorUrl, "test"), v = loadUpgrades().length + 1;
    try {
      const c = await w.newCase(); const as = (sql: string, ...values: unknown[]) => refusedWith(boss.query(sql, values)), ask = async (sql: string, ...values: unknown[]) => (await boss.query(`SELECT caseward.${sql} AS a`, values)).rows[0].a;
      for (const t of ["complaints", "orders", "messages", "evidence", "actions", "approvals", "users", "attention"]) assert.equal(await as(`SELECT 1 FROM caseward.${t}`), "42501", t);
      for (const sql of ["UPDATE caseward.runtime_leader SET epoch = 9", "DELETE FROM caseward.worker_runs", `SELECT caseward.take_case('${c.id}', ${v}, NULL, 1000)`, "SELECT caseward.shut_out('{1}', 'x', NULL)"]) assert.equal(await as(sql), "42501", sql);
      for (const f of ["lead('x', 1, 1)", "keep_lead(1, 1, 1)", "leave_lead(1)", "begin_run(1, 'x', 'y')", "end_run(1, 1, 'x', NULL)", "recover(1)", "shut_out('{1}', 'x', NULL)"]) for (const p of [w.worker, w.web]) assert.equal(await refusedWith(p.query(`SELECT caseward.${f}`)), "42501", f);

      const first = await ask("lead('a', $1, 60000)", v); assert.ok(first); assert.equal(await ask("lead('b', $1, 60000)", v), null, "only one leads");
      const run = await ask("begin_run($1, 'h', 't1')", first); assert.equal(await as("SELECT caseward.begin_run($1, 'h', 't2')", first), "CW004", "no second worker while the first may be running");
      assert.equal(await refusedWith(w.worker.query("SELECT caseward.take_case($1, $2, NULL, 1000)", [c.id, v])), "CW003", "a worker nobody supervises gets nothing while a parent leads");
      const { epoch } = (await w.worker.query("SELECT caseward.take_case($1, $2, $3, 60000) AS epoch", [c.id, v, run])).rows[0]; assert.ok(epoch);

      await ask("leave_lead($1)", first); const second = await ask("lead('b', $1, 60000)", v); assert.ok(BigInt(second) > BigInt(first));
      for (const sql of ["begin_run($1, 'h', 't3')", `end_run($1, ${run}, 'x', NULL)`, "recover($1)"]) assert.equal(await as(`SELECT caseward.${sql}`, first), "CW003", `the earlier leader: ${sql}`);
      assert.equal(await ask("keep_lead($1, $2, 60000)", first, v), false);
      await ask("recover($1)", second);
      const db = await w.worker.connect(); try {
        await db.query("SELECT set_config('caseward.fence', $1, false)", [`${epoch}:${c.id}`]);
        assert.equal(await refusedWith(db.query("UPDATE caseward.complaints SET failures = 0 WHERE id = $1", [c.id])), "CW003", "the shut-out worker can't write");
        assert.equal((await db.query("SELECT caseward.renew_case($1, 60000) AS a", [c.id])).rows[0].a, false); assert.equal((await db.query("SELECT caseward.heartbeat($1, 'x', 0) AS a", [run])).rows[0].a, false);
        assert.equal(await refusedWith(db.query("SELECT caseward.take_case($1, $2, $3, 60000)", [c.id, v, run])), "CW003", "or take a case again");
      } finally { await db.query("SELECT set_config('caseward.fence', '', false), pg_advisory_unlock_all()"); db.release(); }
    } finally { await boss.end(); await w.close(); }
  });
});
