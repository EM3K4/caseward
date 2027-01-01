// The fault that R2 and R3 exist to close: an old sender, believed gone, wakes up late and sends the refund again.
// The provider here has NO repeat protection, so nothing outside CASEWARD can hide a second request. Pass or fail is the provider's own count.
// Before the fix (commit 41ca9c5) the sender was a worker, and the same story ended with 2 requests and 2 refunds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openClient } from "../src/db/connect.ts";
import { leadAndDispatch, moment, refusedWith, startDispatcher, steps, until, world } from "./helpers.ts";

const skip = process.platform === "win32" ? "needs a way to freeze a process" : false;
for (const frozen of ["before its last check", "in the instant after its last check"] as const) test(`an old dispatcher, frozen ${frozen}, wakes after a manager has dealt with its unclear refund: the money leaves at most once`, { skip }, async (t) => {
  const w = await world({}, undefined, "simulated-neither"), { approved } = steps(() => w), c = await approved(); await w.work(c.id);
  const count = async (when: string) => { const n = await w.provider.count(c.orderId); t.diagnostic(`${when}: requests ${n.requests}, refunds executed ${n.refunds}, case ${await w.status(c.id)}, action ${(await w.action(c.id)).status}`); return n; };
  try {
    const old = startDispatcher(w, { pauseAt: "permitted", pastLastCheck: frozen === "in the instant after its last check" });
    await until("the old dispatcher to hold a permission to send", () => old.points().at(-1) === "permitted"); old.child.kill("SIGSTOP");
    await leadAndDispatch(w); await w.run(c.id); assert.equal((await w.action(c.id)).status, "UNKNOWN"); assert.equal(await w.status(c.id), "HUMAN_REVIEW");
    assert.deepEqual(await count("a person holds the case"), { requests: 0, refunds: 0 });

    // The manager honestly believes that nothing was sent. None of that gives CASEWARD permission to send again
    const decide = async (choice: string) => refusedWith(w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), choice, "Checked with the provider: nothing there")), key = (await w.action(c.id)).action_key;
    assert.equal(await decide("confirm_not_sent"), "CW004"); assert.equal(await decide("propose_refund"), "CW004");
    await w.confirmWithProvider(w.web, "m1", key, { finding: "not_carried_out", reference: "TICKET-7", toldBy: "Provider support", toldAt: new Date(), statement: "No such refund exists" }); await w.run(c.id);
    assert.equal((await w.action(c.id)).status, "NOT_EXECUTED"); assert.equal(await decide("propose_refund"), "CW004"); assert.equal(await decide("propose_replacement"), "CW004");
    assert.deepEqual(await count("the manager recorded what the provider said"), { requests: 0, refunds: 0 });

    old.child.kill("SIGCONT"); old.child.send("carry on"); await until("the old dispatcher to end", () => old.child.exitCode !== null); await moment(300); await w.run(c.id);
    const end = await count("the old dispatcher has woken up"), most = frozen === "before its last check" ? 0 : 1;
    assert.deepEqual(end, { requests: most, refunds: most }); assert.equal((await w.action(c.id)).status, "NOT_EXECUTED", "its late answer changes nothing"); assert.equal(await decide("propose_refund"), "CW004");
    const late = await w.rows("SELECT payload->>'answer' AS answer FROM evidence WHERE complaint_id = $1 AND source = 'late_answer'", c.id); assert.deepEqual(late, [{ answer: most ? "accepted" : "never_left" }], "but it is never lost");
  } finally { await w.close(); }
});

test("an old worker that wakes up has nothing to send with", async () => {
  const w = await world({}, undefined, "simulated-neither"), { approved } = steps(() => w), c = await approved(); await w.work(c.id);
  const db = await openClient(w.workerUrl, "old-worker"), key = (await w.action(c.id)).action_key; await db.query("SET search_path = caseward");
  try {
    for (const sql of ["SELECT claim_send(1, $1, 'simulated-neither')", "SELECT begin_send(1, '00000000-0000-0000-0000-000000000001', $1, 5000, 5000)"]) assert.equal(await refusedWith(db.query(sql, [key])), "42501");
    for (const status of ["SENDING", "CONFIRMED", "SETTLED"]) assert.equal(await refusedWith(db.query("UPDATE actions SET status = $2 WHERE action_key = $1", [key, status])), "42501");
    const request = (await w.one("SELECT request FROM action_outbox WHERE action_key = $1", key)).request; // it may read what will be sent, but it was never given the provider's token
    for (const headers of [{}, { authorization: "Bearer guess" }] as Record<string, string>[]) assert.equal((await fetch(`${w.provider.url}/actions`, { method: "POST", headers, body: JSON.stringify(request) })).status, 401);
    assert.deepEqual(await w.provider.count(c.orderId), { requests: 0, refunds: 0 }); await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 });
  } finally { await db.end(); await w.close(); }
});
