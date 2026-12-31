// Real worker processes, killed with SIGKILL at the worst moments. Pass or fail is read from the provider's own ledger and the shared record.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openClient, openPool } from "../src/db/connect.ts";
import { cannotRunHosted, parallel, refusedWith, startProvider, startWorker, steps, until, world, wrongAddress, type World } from "./helpers.ts";

let w: World;
before(async () => { w = await world(); });
after(() => w?.close());

const { approved, isAt, finish, exactlyOne } = steps(() => w);

describe("one refund, wherever the worker is killed", { concurrency: parallel }, () => {
  for (const point of ["approval-accepted", "before-action", "after-sending-mark", "after-provider-reply", "after-result-recorded"])
    test(`killed at: ${point}`, async () => {
      const c = await approved(), first = startWorker(w, c.id, { killAt: point });
      assert.equal(await first.exited, "SIGKILL"); assert.equal(first.points().at(-1), point);
      await finish(c); await exactlyOne(c);
    });
  for (const point of ["during-investigation", "courier-read", "before-proposal-saved"])
    test(`killed at: ${point}`, async () => {
      const c = await w.newCase(), first = startWorker(w, c.id, { killAt: point });
      assert.equal(await first.exited, "SIGKILL"); assert.equal(first.points().at(-1), point);
      const second = startWorker(w, c.id);
      await until("a proposal", isAt(c.id, "AWAITING_APPROVAL")); await second.stop();
      assert.equal((await w.rows("SELECT 1 FROM proposals WHERE complaint_id = $1", c.id)).length, 1);
      await w.approve(c.id); await finish(c); await exactlyOne(c);
    });
  test("killed at: during-verification", async () => {
    const c = await approved(); await w.run(c.id); await w.provider.control("settle", { orderId: c.orderId });
    const first = startWorker(w, c.id, { killAt: "during-verification" });
    assert.equal(await first.exited, "SIGKILL");
    const second = startWorker(w, c.id); await until("a verified outcome", isAt(c.id, "AWAITING_CUSTOMER")); await second.stop();
    await exactlyOne(c);
  });
  test("killed after the refund happened but before CASEWARD knew, then killed again while checking", async () => {
    const provider = await startProvider(); await provider.mode({ replyAfterMs: 3_000 });
    try {
      const c = await approved(), at = { workerUrl: w.workerUrl, provider }, first = startWorker(at, c.id);
      provider.child.on("message", (m: any) => { if (m.committed) first.child.kill("SIGKILL"); });
      assert.equal(await first.exited, "SIGKILL");
      assert.equal((await w.action(c.id)).status, "SENDING"); assert.equal((await provider.ledger(c.orderId)).length, 1);
      const second = startWorker(at, c.id, { killAt: "after-lookup" });
      assert.equal(await second.exited, "SIGKILL");
      const third = startWorker(at, c.id); await until("a confirmed action", isAt(c.id, "FOLLOWING_UP")); await third.stop();
      assert.equal((await provider.control("ledger")).requests, 1, "it was found, not sent again");
      assert.equal((await provider.ledger(c.orderId)).length, 1);
    } finally { provider.stop(); }
  });
});

describe("several workers", () => {
  test("two workers, eight cases arriving together: one refund each", async (t) => {
    const workers = [startWorker(w, undefined), startWorker(w, undefined)];
    try {
      await until("both workers to start", () => workers.every((x) => x.points().length > 0));
      const cases = await Promise.all(Array.from({ length: 8 }, () => w.newCase()));
      await Promise.all(cases.map(async (c) => {
        await until("a proposal", isAt(c.id, "AWAITING_APPROVAL")); await w.approve(c.id); await until("a confirmed action", isAt(c.id, "FOLLOWING_UP"));
        assert.equal((await w.provider.ledger(c.orderId)).length, 1);
        assert.equal((await w.rows("SELECT 1 FROM proposals WHERE complaint_id = $1", c.id)).length, 1);
      }));
    } finally { await Promise.all(workers.map((x) => x.stop())); }
    const shares = workers.map((x) => new Set([...x.output().matchAll(/^=(\S+) done$/gm)].map((m) => m[1])).size);
    t.diagnostic(`cases touched by each worker: ${shares.join(" and ")}`);
    assert.ok(shares.every((n) => n > 0), "both workers did some of the work");
  });

  for (const otherMachine of [false, true]) for (const pauseAt of ["after-sending-mark", "courier-read"])
    test(`a cut-off worker is still running when another takes its case (paused at: ${pauseAt}, ${otherMachine ? "on another machine" : "same machine"})`, async () => {
      const c = pauseAt === "courier-read" ? await w.newCase() : await approved();
      const old = startWorker(w, c.id, { pauseAt, otherMachine });
      await until("the old worker to pause", () => old.points().at(-1) === pauseAt);
      // The connection holding its claim on this case drops, as in a network fault. The process and its other connections live on.
      const claims = await w.rows("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND (classid::bigint << 32) + objid::bigint = hashtextextended('caseward:' || $1, 0)", c.id);
      assert.equal(claims.length, 1); await w.worker.query("SELECT pg_terminate_backend($1)", [claims[0].pid]);
      const next = pauseAt === "courier-read" ? "AWAITING_APPROVAL" : "FOLLOWING_UP";
      const fresh = startWorker(w, c.id); await until("the new worker to finish", isAt(c.id, next)); await fresh.stop();
      const count = () => w.one("SELECT (SELECT count(*) FROM evidence WHERE complaint_id = $1) AS e, (SELECT count(*) FROM complaint_events WHERE complaint_id = $1) - count(*) AS n FROM complaint_events WHERE complaint_id = $1 AND what = 'none'", c.id);
      const saved = await count(); const workflow = await w.rows("SELECT id, record FROM omega.omega_workflow_runs WHERE record->'metadata'->>'threadId' LIKE $1 ORDER BY id", `${c.id}:%`);
      assert.equal(old.child.exitCode ?? old.child.signalCode, null, "the old worker is still running"); old.child.send("carry on");
      await until("the old worker to notice", () => / outdated/.test(old.output())); await old.stop();
      assert.deepEqual(await count(), saved, "it could not add anything to the record");
      assert.deepEqual(await w.rows("SELECT id, record FROM omega.omega_workflow_runs WHERE record->'metadata'->>'threadId' LIKE $1 ORDER BY id", `${c.id}:%`), workflow, "or to Omega's checkpoints");
      assert.equal((await w.provider.ledger(c.orderId)).length, pauseAt === "courier-read" ? 0 : 1);
    });

  test("Omega's tables refuse an outdated worker, and a worker holding no case", async () => {
    const c = await w.newCase(); await w.run(c.id);
    const db = await openClient(w.workerUrl, "test");
    const touch = () => refusedWith(db.query("UPDATE omega.omega_workflow_runs SET status = status"));
    assert.equal(await touch(), "CW003");
    await db.query("SELECT set_config('caseward.fence', $1, false)", [`0:${c.id}`]); assert.equal(await touch(), "CW003");
    const { owner_epoch } = await w.one("SELECT owner_epoch FROM complaints WHERE id = $1", c.id);
    await db.query("SELECT set_config('caseward.fence', $1, false)", [`${owner_epoch}:${c.id}`]); assert.equal(await touch(), "accepted");
    await db.end();
  });
});

describe("faults outside the worker", () => {
  test("the refund happens but the reply is lost", async () => {
    const provider = await startProvider(); await provider.mode({ loseReply: true });
    const c = await approved();
    assert.equal(await w.run(c.id, { provider: provider.client }), "will retry");
    assert.equal((await w.action(c.id)).status, "UNKNOWN");
    await w.run(c.id, { provider: provider.client });
    assert.equal(await w.status(c.id), "FOLLOWING_UP");
    assert.equal((await provider.control("ledger")).requests, 1); provider.stop();
  });
  test("provider down: UNKNOWN survives a restart, goes to a person, then is found and carried on when it returns", async () => {
    const provider = await startProvider(); await provider.mode({ loseReply: true });
    const c = await approved(); await w.run(c.id, { provider: provider.client }); await provider.mode({ loseReply: false, down: true });
    for (let i = 0; i < 4; i++) await w.run(c.id, { provider: provider.client });
    assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.equal((await w.action(c.id)).status, "UNKNOWN");
    assert.equal(await refusedWith(w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), "propose_refund", "just refund")), "CW004", "no second refund while the first is unknown");
    await provider.mode({ down: false }); await w.run(c.id, { provider: provider.client });
    assert.equal(await w.status(c.id), "FOLLOWING_UP"); assert.equal((await provider.ledger(c.orderId)).length, 1); provider.stop();
  });
  test("a provider that ignores repeat protection: never re-sent on a guess, a manager decides", async () => {
    const provider = await startProvider(); await provider.mode({ honoursKeys: false });
    const at = { workerUrl: w.workerUrl, provider }, c = await approved(), first = startWorker(at, c.id, { killAt: "after-sending-mark" });
    await provider.control("scans", { orderId: c.orderId, scans: wrongAddress });
    assert.equal(await first.exited, "SIGKILL");
    await w.run(c.id, { provider: provider.client });
    assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.equal((await provider.control("ledger")).requests, 0);
    const v = await w.evidenceVersion(c.id);
    assert.equal(await refusedWith(w.decideCase(w.web, "s1", c.id, v, "confirm_not_sent", "checked")), "CW002");
    await w.decideCase(w.web, "m1", c.id, v, "confirm_not_sent", "Checked with the provider by phone"); await w.run(c.id, { provider: provider.client });
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL"); await w.approve(c.id); await w.run(c.id, { provider: provider.client });
    assert.equal((await provider.ledger(c.orderId)).length, 1); provider.stop();
  });
  test("new evidence while the outcome is unknown: not sent again, a person decides", async () => {
    const c = await approved(), first = startWorker(w, c.id, { killAt: "after-sending-mark" }); await first.exited;
    await w.customerReply(w.web, "cu1", c.id, "It turned up"); await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.equal((await w.provider.ledger(c.orderId)).length, 0);
  });
  test("the provider refuses the refund: recorded as failed, never reported as done", async () => {
    const provider = await startProvider(); await provider.mode({ reject: true });
    const c = await approved(); await w.run(c.id, { provider: provider.client });
    assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.equal((await w.action(c.id)).status, "FAILED"); provider.stop();
  });
  test("database cut off for two seconds in the middle of a refund", { skip: cannotRunHosted }, async () => {
    const c = await approved(), worker = startWorker(w, c.id, { pauseAt: "after-provider-reply" }), name = new URL(w.adminUrl).pathname.slice(1);
    await until("the refund to be sent", () => worker.points().at(-1) === "after-provider-reply");
    const root = await openClient(process.env.TEST_DATABASE_URL!, "test");
    await root.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`); await root.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [name]);
    worker.child.send("carry on"); await new Promise((r) => setTimeout(r, 2_000));
    assert.match(worker.output(), /trying again/);
    await root.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`); await root.end();
    await until("a confirmed action", isAt(c.id, "FOLLOWING_UP")); await worker.stop();
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
  });
  test("a connection cut between two queries doesn't stop the process", async () => {
    const pool = openPool(w.workerUrl, "test", 1), held = await pool.connect(), { pid } = (await held.query("SELECT pg_backend_pid() AS pid")).rows[0];
    const lost = new Promise((r) => held.once("end", r)); await w.worker.query("SELECT pg_terminate_backend($1)", [pid]); await lost;
    await assert.rejects(held.query("SELECT 1")); held.release();
    assert.equal((await pool.query("SELECT 1 AS one")).rows[0].one, 1, "a new connection takes its place"); await pool.end();
  });
  test("every worker connection cut again and again for two seconds, in the middle of a refund", async () => {
    const c = await approved(), worker = startWorker(w, c.id, { pauseAt: "after-provider-reply" });
    await until("the refund to be sent", () => worker.points().at(-1) === "after-provider-reply");
    const db = await openClient(w.workerUrl, "test"); let cut = 0;
    const cutAll = async () => { cut += (await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = current_user AND datname = current_database() AND pid <> pg_backend_pid()")).rowCount!; };
    await cutAll(); assert.ok(cut > 0, "the worker lost its connections");
    worker.child.send("carry on");
    for (const start = Date.now(); Date.now() - start < 2_000; await new Promise((r) => setTimeout(r, 100))) await cutAll();
    await db.end();
    await until("a confirmed action", isAt(c.id, "FOLLOWING_UP")); await worker.stop();
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
  });
  test("the simulated provider keeps its ledger when restarted", async () => {
    const file = join(tmpdir(), `ledger-${process.pid}.jsonl`), a = await startProvider(file);
    await a.client.send({ key: "k", kind: "refund", orderId: "x", amount: 1 }); a.stop();
    const b = await startProvider(file); assert.ok((await b.client.find("k")).found); b.stop(); rmSync(file);
  });
});
