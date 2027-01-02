// Real worker processes, killed with SIGKILL at the worst moments. Pass or fail is read from the provider's own ledger and the shared record.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openClient, openPool } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import { cannotRunHosted, parallel, quick, refusedWith, startProvider, startWorker, steps, until, world, type World } from "./helpers.ts";

let w: World;
before(async () => { w = await world(); });
after(() => w?.close());

const { approved, isAt, finish, exactlyOne } = steps(() => w);

// The dispatcher's own crashes are in dispatch.test.ts
describe("one refund, wherever the worker is killed", { concurrency: parallel }, () => {
  let dispatcher: ReturnType<World["keepDispatching"]>; before(() => { dispatcher = w.keepDispatching(); }); after(() => dispatcher.stop());
  for (const point of ["approval-accepted", "before-result-taken", "after-result-recorded"])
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
});

describe("owning a case lasts a limited time", () => {
  test("an owner whose time ran out can't write or renew, even if nobody has taken over", async () => {
    const c = await w.newCase(), db = await openClient(w.workerUrl, "test"), write = () => refusedWith(db.query("UPDATE caseward.complaints SET failures = 0 WHERE id = $1", [c.id])), renew = async () => (await db.query("SELECT caseward.renew_case($1, 1500) AS mine", [c.id])).rows[0].mine;
    const { epoch } = (await db.query("SELECT caseward.take_case($1, $2, NULL, 1500) AS epoch", [c.id, programVersion])).rows[0]; await db.query("SELECT set_config('caseward.fence', $1, false)", [`${epoch}:${c.id}`]);
    assert.equal(await write(), "accepted"); assert.equal(await renew(), true); await new Promise((r) => setTimeout(r, 1_700));
    assert.equal(await write(), "CW003"); assert.equal(await renew(), false); assert.equal((await w.one("SELECT owner_epoch FROM complaints WHERE id = $1", c.id)).owner_epoch, epoch, "nobody else took it"); await db.end();
  });
  test("a hung worker that nobody watches loses its case, though it is alive and connected", async () => {
    const c = await w.newCase(), hung = startWorker(w, c.id, { pauseAt: "courier-read", limits: { ...quick, work: 1_500 } });
    await until("it to hang", () => hung.points().at(-1) === "courier-read"); const other = startWorker(w, c.id);
    await until("another worker to finish the step", async () => (await w.status(c.id)) === "AWAITING_APPROVAL"); assert.equal(hung.child.exitCode ?? hung.child.signalCode, null, "it is still running"); await other.stop(); await hung.stop();
  });
});

describe("faults outside the worker", () => {
  test("Omega's tables refuse an outdated worker, and a worker holding no case", async () => {
    const c = await w.newCase(); await w.run(c.id);
    const db = await openClient(w.workerUrl, "test");
    const touch = () => refusedWith(db.query("UPDATE omega.omega_workflow_runs SET status = status"));
    assert.equal(await touch(), "CW003");
    await db.query("SELECT set_config('caseward.fence', $1, false)", [`0:${c.id}`]); assert.equal(await touch(), "CW003");
    const { owner_epoch } = await w.one("SELECT owner_epoch FROM complaints WHERE id = $1", c.id);
    await db.query("SELECT set_config('caseward.fence', $1, false)", [`${owner_epoch}:${c.id}`]); assert.equal(await touch(), "CW003"); // it handed the case back
    const { epoch } = (await db.query("SELECT caseward.take_case($1, $2, NULL, 60000) AS epoch", [c.id, programVersion])).rows[0];
    await db.query("SELECT set_config('caseward.fence', $1, false)", [`${epoch}:${c.id}`]); assert.equal(await touch(), "accepted");
    await db.end();
  });
  test("the refund happens but the reply is lost", async () => {
    const c = await approved(); await w.provider.mode({ loseReply: true }); await w.work(c.id); await w.dispatch({ onlyCase: c.id }); await w.provider.mode({ loseReply: false });
    assert.equal((await w.action(c.id)).status, "UNKNOWN"); await w.run(c.id);
    assert.equal(await w.status(c.id), "FOLLOWING_UP"); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 }, "it was found, not sent again");
  });
  test("provider down: UNKNOWN survives a restart, goes to a person, then is found and carried on when it returns", async () => {
    const c = await approved(); await w.provider.mode({ loseReply: true }); await w.work(c.id); await w.dispatch({ onlyCase: c.id }); await w.provider.mode({ loseReply: false, down: true });
    await w.run(c.id); assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.equal((await w.action(c.id)).status, "UNKNOWN");
    assert.equal(await refusedWith(w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), "propose_refund", "just refund")), "CW004", "no second refund while the first is unknown");
    await w.provider.mode({ down: false }); await w.run(c.id);
    assert.equal(await w.status(c.id), "FOLLOWING_UP"); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 });
  });
  test("new evidence while the outcome is unknown: not sent again, a person decides", async () => {
    const c = await approved(); await w.work(c.id); await w.dispatch({ onlyCase: c.id, payments: { ...w.provider.payments, send: async () => ({ how: "unclear", why: "the line went dead" }) } });
    assert.equal((await w.action(c.id)).status, "UNKNOWN"); await w.customerReply(w.web, "cu1", c.id, "It turned up"); await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.deepEqual(await w.provider.count(c.orderId), { requests: 0, refunds: 0 });
  });
  test("the provider refuses the refund: recorded as failed, never reported as done", async () => {
    const c = await approved(); await w.provider.mode({ reject: true }); await w.run(c.id); await w.provider.mode({ reject: false });
    assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.equal((await w.action(c.id)).status, "FAILED"); assert.doesNotMatch((await w.toCustomer(c.id)).join("\n").replace(/No refund was completed through that request/, ""), /accepted it|\bcomplete/, "that sentence is the only mention of completion");
  });
  test("database cut off for two seconds in the middle of a refund", { skip: cannotRunHosted }, async () => {
    const c = await approved(), worker = startWorker(w, c.id, { pauseAt: "before-result-taken" }), dispatcher = w.keepDispatching(), name = new URL(w.adminUrl).pathname.slice(1);
    await until("the refund to be sent", () => worker.points().at(-1) === "before-result-taken");
    const root = await openClient(process.env.TEST_DATABASE_URL!, "test");
    await root.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`); await root.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [name]);
    worker.child.send("carry on"); await new Promise((r) => setTimeout(r, 2_000));
    assert.match(worker.output(), /trying again/);
    await root.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`); await root.end();
    await until("a confirmed action", isAt(c.id, "FOLLOWING_UP")); await worker.stop(); await dispatcher.stop();
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
  });
  test("a connection cut between two queries doesn't stop the process", async () => {
    const pool = openPool(w.workerUrl, "test", 1), held = await pool.connect(), { pid } = (await held.query("SELECT pg_backend_pid() AS pid")).rows[0];
    const lost = new Promise((r) => held.once("end", r)); await w.worker.query("SELECT pg_terminate_backend($1)", [pid]); await lost;
    await assert.rejects(held.query("SELECT 1")); held.release();
    assert.equal((await pool.query("SELECT 1 AS one")).rows[0].one, 1, "a new connection takes its place"); await pool.end();
  });
  test("every worker connection cut again and again for two seconds, in the middle of a refund", async () => {
    const c = await approved(), worker = startWorker(w, c.id, { pauseAt: "before-result-taken" }), dispatcher = w.keepDispatching();
    await until("the refund to be sent", () => worker.points().at(-1) === "before-result-taken");
    const db = await openClient(w.workerUrl, "test"); let cut = 0;
    const cutAll = async () => { cut += (await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = current_user AND datname = current_database() AND pid <> pg_backend_pid()")).rowCount!; };
    await cutAll(); assert.ok(cut > 0, "the worker lost its connections");
    worker.child.send("carry on");
    for (const start = Date.now(); Date.now() - start < 2_000; await new Promise((r) => setTimeout(r, 100))) await cutAll();
    await db.end();
    await until("a confirmed action", isAt(c.id, "FOLLOWING_UP")); await worker.stop(); await dispatcher.stop();
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
  });
  const order = { key: "k:x", kind: "refund", orderId: "x", amount: 1, currency: "INR" };
  test("the simulated provider keeps its books when restarted", async () => {
    const file = join(tmpdir(), `ledger-${process.pid}.jsonl`), a = await startProvider(file);
    await a.payments.send(order, () => true); a.stop();
    const b = await startProvider(file); assert.equal((await b.payments.find(order)).how, "found"); await b.payments.send(order, () => true); assert.deepEqual(await b.count("x"), { requests: 2, refunds: 1 }); b.stop(); rmSync(file);
  });
  test("and where there is no lasting disk, in a table CASEWARD can't touch, even with two copies running", { skip: cannotRunHosted }, async () => {
    const { prepareSimulator } = await import("../src/db/setup.ts"), url = await prepareSimulator(w.adminUrl); await prepareSimulator(w.adminUrl);
    const a = await startProvider(undefined, "simulated", url), b = await startProvider(undefined, "simulated", url);
    const sent = await Promise.all([a, b, a, b].map((p) => p.payments.send(order, () => true))); assert.equal(new Set(sent.map((s) => s.how === "accepted" && s.ref)).size, 1); assert.deepEqual(await b.count("x"), { requests: 4, refunds: 1 }); a.stop(); b.stop();
    const again = await startProvider(undefined, "simulated", url); assert.equal((await again.payments.find(order)).how, "found"); again.stop();
    for (const login of [w.workerUrl, w.supervisorUrl, w.dispatcherUrl, url]) { const db = await openClient(login, "test"); assert.equal(await refusedWith(db.query(login === url ? "SELECT 1 FROM caseward.orders" : "SELECT 1 FROM sim_provider.ledger")), "42501"); await db.end(); }
  });
});
