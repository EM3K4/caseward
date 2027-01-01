// Two real worker processes at once. This file never runs a worker inside the test program, so it fits the free hosted plan's memory.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startWorker, steps, until, world, type World } from "./helpers.ts";

let w: World, dispatcher: ReturnType<World["keepDispatching"]>;
before(async () => { w = await world(); dispatcher = w.keepDispatching(); });
after(async () => { await dispatcher?.stop(); await w?.close(); });

const { isAt } = steps(() => w);
const approvedByWorker = async () => {
  const c = await w.newCase(), worker = startWorker(w, c.id);
  try { await until("a proposal", isAt(c.id, "AWAITING_APPROVAL")); } finally { await worker.stop(); }
  await w.approve(c.id); return c;
};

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

  for (const otherMachine of [false, true]) for (const pauseAt of ["before-result-taken", "courier-read"])
    test(`a cut-off worker is still running when another takes its case (paused at: ${pauseAt}, ${otherMachine ? "on another machine" : "same machine"})`, async (t) => {
      const c = pauseAt === "courier-read" ? await w.newCase() : await approvedByWorker();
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
      assert.deepEqual(await w.provider.count(c.orderId), pauseAt === "courier-read" ? { requests: 0, refunds: 0 } : { requests: 1, refunds: 1 });
      const n = await w.provider.count(c.orderId); t.diagnostic(`evidence: refund requests sent ${n.requests}, refunds executed ${n.refunds} (both counted by the provider)`);
    });
});
