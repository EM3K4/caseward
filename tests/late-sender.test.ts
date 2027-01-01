// The fault that R2 and R3 exist to close: an old sender, believed gone, wakes up late and sends the refund again.
// The provider here has NO repeat protection, so nothing outside CASEWARD can hide a second request. Pass or fail is the provider's own count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startProvider, startWorker, steps, until, world, wrongAddress } from "./helpers.ts";

test("an old worker wakes after a manager has dealt with its unclear refund: the money still leaves once", async (t) => {
  const w = await world(), provider = await startProvider(); await provider.mode({ honoursKeys: false });
  const { isAt } = steps(() => w), at = { workerUrl: w.workerUrl, provider }, c = await w.newCase();
  const count = async (when: string) => { const all = await provider.control("ledger"), n = { requests: all.requests as number, refunds: (await provider.ledger(c.orderId)).length }; t.diagnostic(`${when}: requests ${n.requests}, refunds executed ${n.refunds}, case ${await w.status(c.id)}`); return n; };
  try {
    await provider.control("scans", { orderId: c.orderId, scans: wrongAddress });
    await w.run(c.id, { provider: provider.client }); await w.approve(c.id);
    const old = startWorker(at, c.id, { pauseAt: "after-sending-mark", otherMachine: true });
    await until("the old worker to pause just before sending", () => old.points().at(-1) === "after-sending-mark");
    // Its claim on the case drops, as in a network fault. The process itself lives on.
    for (const { pid } of await w.rows("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND (classid::bigint << 32) + objid::bigint = hashtextextended('caseward:' || $1, 0)", c.id)) await w.worker.query("SELECT pg_terminate_backend($1)", [pid]);
    const fresh = startWorker(at, c.id); await until("the case to reach a person", isAt(c.id, "HUMAN_REVIEW")); await fresh.stop();
    await count("a person holds the case");
    await w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), "confirm_not_sent", "Checked with the provider: nothing there");
    const again = startWorker(at, c.id); await until("a new proposal", isAt(c.id, "AWAITING_APPROVAL")); await w.approve(c.id);
    await until("the new refund", isAt(c.id, "FOLLOWING_UP")); await again.stop();
    await count("the manager believed nothing was sent, and approved again");
    old.child.send("carry on"); await until("the old worker to notice", () => / outdated/.test(old.output())); await old.stop();
    const end = await count("the old worker has woken up");
    assert.equal(end.refunds, 1, "the same money must never leave twice"); assert.equal(end.requests, 1, "nor may a second request leave CASEWARD");
  } finally { provider.stop(); await w.close(); }
});
