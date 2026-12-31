// The whole missing-delivery journey, and the four rules the owner added for milestone 1.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { policy, refusedWith, world, type World } from "./helpers.ts";

let w: World;
before(async () => { w = await world(); });
after(() => w.close());

test("from complaint to resolved, on one record", async () => {
  const c = await w.newCase();
  await w.run(c.id);
  assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
  assert.equal((await w.provider.ledger(c.orderId)).length, 0, "nothing may be sent before approval");
  await w.approve(c.id); await w.run(c.id);
  assert.equal(await w.status(c.id), "FOLLOWING_UP");
  assert.equal((await w.action(c.id)).status, "CONFIRMED");
  assert.ok(!(await w.toCustomer(c.id)).some((m) => /as complete/.test(m)), "accepted is not complete");
  await w.provider.control("settle", { orderId: c.orderId }); await w.run(c.id);
  assert.equal(await w.status(c.id), "AWAITING_CUSTOMER");
  await w.answerOutcome(w.web, "cu1", c.id, "fixed"); await w.run(c.id);
  assert.equal(await w.status(c.id), "RESOLVED");
  const ledger = await w.provider.ledger(c.orderId);
  assert.equal(ledger.length, 1); assert.equal(ledger[0].amount, 1499);
  assert.equal((await w.one("SELECT status FROM commitments WHERE complaint_id = $1", c.id)).status, "KEPT");
});

describe("1. new evidence cancels an approval", () => {
  test("evidence after approval, before sending: not sent, and a fresh approval is needed", async () => {
    const c = await w.newCase();
    await w.run(c.id); await w.approve(c.id);
    const first = await w.proposal(c.id);
    await w.businessNote(w.web, "s1", c.id, "The driver has just returned the parcel to us", "business_only");
    await w.run(c.id);
    assert.equal((await w.provider.ledger(c.orderId)).length, 0);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    const second = await w.proposal(c.id);
    assert.notEqual(second.id, first.id);
    assert.ok((await w.rows("SELECT body FROM messages WHERE complaint_id = $1 AND audience = 'managers'", c.id)).some((m) => /no longer counts/.test(m.body)));
    assert.equal(await refusedWith(w.decideProposal(w.web, "m1", first.id, "approved", "again")), "CW001", "the old request can't be approved again");
    await w.approve(c.id); await w.run(c.id);
    assert.equal(await w.status(c.id), "FOLLOWING_UP");
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
    assert.equal((await w.action(c.id)).proposal_id, second.id);
  });

  test("evidence arriving after the action is prepared, one moment before it is sent", async () => {
    const c = await w.newCase();
    await w.run(c.id); await w.approve(c.id);
    const { onReached } = await import("../src/case/session.ts");
    onReached(async (point) => { if (point === "before-action") { onReached(async () => {}); await w.customerReply(w.web, "cu1", c.id, "My neighbour has just brought it round"); } });
    await w.run(c.id);
    assert.equal((await w.provider.ledger(c.orderId)).length, 0);
    assert.deepEqual((await w.rows("SELECT status FROM actions WHERE complaint_id = $1", c.id)).map((a) => a.status), ["CANCELLED"]);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
  });

  test("evidence and sending at the same instant: 25 races, never both", async () => {
    let sent = 0, stopped = 0;
    for (let i = 0; i < 25; i++) {
      const c = await w.newCase(); await w.run(c.id); await w.approve(c.id);
      await Promise.all([w.run(c.id), new Promise((r) => setTimeout(r, i * 4)).then(() => w.customerReply(w.web, "cu1", c.id, `late news ${i}`))]);
      const n = (await w.provider.ledger(c.orderId)).length;
      const { before } = await w.one(`SELECT EXISTS (SELECT 1 FROM complaint_events s WHERE s.complaint_id = $1 AND s.what = 'action' AND s.detail->>'status' = 'SENDING'
        AND s.id > (SELECT max(id) FROM complaint_events WHERE complaint_id = $1 AND what = 'approved')) AS before`, c.id);
      assert.equal(n, before ? 1 : 0);
      if (n) { sent++; assert.ok(await w.one("SELECT 1 FROM complaint_events WHERE complaint_id = $1 AND what = 'evidence_after_action_sent'", c.id), "late evidence must be flagged"); }
      else { stopped++; assert.notEqual((await w.action(c.id))?.status ?? "none", "CONFIRMED"); }
    }
    console.log(`      sent before the evidence: ${sent}; stopped by the evidence: ${stopped}`);
    assert.ok(sent > 0 && stopped > 0, "the races must cover both orders");
  });

  test("reading the same courier record again changes nothing; a changed one does", async () => {
    const c = await w.newCase(); await w.run(c.id);
    const v = await w.evidenceVersion(c.id);
    const add = (payload: string) => w.admin.query("INSERT INTO caseward.evidence (complaint_id, source, source_kind, payload) VALUES ($1, 'courier_scans', 'simulated', $2)", [c.id, payload]);
    await add(JSON.stringify({ address: "Rose Garden, 560043", status: "DELIVERED" }));
    assert.equal(await w.evidenceVersion(c.id), v);
    await add(JSON.stringify({ status: "RETURNED" }));
    assert.equal(Number(await w.evidenceVersion(c.id)), Number(v) + 1);
  });

  test("evidence after sending can't recall it, but managers are told", async () => {
    const c = await w.newCase(); await w.run(c.id); await w.approve(c.id); await w.run(c.id);
    await w.customerReply(w.web, "cu1", c.id, "Found it!"); await w.run(c.id);
    assert.ok((await w.rows("SELECT body FROM messages WHERE complaint_id = $1 AND audience = 'managers'", c.id)).some((m) => /after this action was sent/.test(m.body)));
  });
});

describe("2. only an authorised manager can approve a refund", () => {
  test("staff, another business's manager, the customer and the judge are all refused", async () => {
    const c = await w.newCase(); await w.run(c.id);
    for (const who of ["s1", "m2", "cu1", "j"]) assert.equal(await refusedWith(w.approve(c.id, who)), "CW002", who);
    await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    assert.equal((await w.provider.ledger(c.orderId)).length, 0);
    await w.approve(c.id, "m1");
  });
  test("staff can't decline a refund either, or use a manager's name", async () => {
    const c = await w.newCase(); await w.run(c.id);
    const p = (await w.proposal(c.id)).id;
    assert.equal(await refusedWith(w.decideProposal(w.web, "s1", p, "declined", "no")), "CW002");
    assert.equal(await refusedWith(w.as(w.web, "s1", (db) => db.query("INSERT INTO approvals (proposal_id, decision, reason, decided_by) VALUES ($1, 'approved', 'x', 'm1')", [p]))), "42501");
  });
  test("authority removed after approving: nothing is sent, a person takes over", async () => {
    const c = await w.newCase({ ...{ status: "DELIVERED", address: "Elsewhere" } }, "cu1", "b2");
    await w.run(c.id); await w.approve(c.id, "m2");
    await w.admin.query("UPDATE caseward.users SET business_role = 'staff' WHERE id = 'm2'");
    await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW");
    assert.equal((await w.provider.ledger(c.orderId)).length, 0);
    await w.admin.query("UPDATE caseward.users SET business_role = 'manager' WHERE id = 'm2'");
  });
  test("staff may approve a courier trace, when policy asks for approval", async () => {
    await w.publishPolicy(w.web, "m2", "b2", { ...policy, auto: {} });
    const c = await w.newCase({ status: "IN_TRANSIT" }, "cu2", "b2"); await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    await w.admin.query("INSERT INTO caseward.users (id, display_name, role, business_id, business_role) VALUES ('s2', 'Staff Two', 'business', 'b2', 'staff')");
    await w.approve(c.id, "s2"); await w.run(c.id);
    assert.equal(await w.status(c.id), "FOLLOWING_UP");
  });
  test("a declined refund is never sent and never counts as resolved", async () => {
    const c = await w.newCase(); await w.run(c.id);
    await w.decideProposal(w.web, "m1", (await w.proposal(c.id)).id, "declined", "Parcel was collected in store"); await w.run(c.id);
    assert.equal(await w.status(c.id), "DECLINED");
    assert.equal((await w.provider.ledger(c.orderId)).length, 0);
  });
});

describe("3. the business doesn't respond", () => {
  test("reminder, then escalation, with the customer told who the case waits on", async () => {
    const c = await w.newCase(); await w.run(c.id);
    assert.equal((await w.viewCase(w.web, "cu1", c.id))!.waitingOn, "Shop One");
    assert.equal(await w.needsAttention(c.id), false);
    await w.advanceClock(w.web, "j", 25);
    assert.equal(await w.needsAttention(c.id), true);
    await w.run(c.id); await w.run(c.id);
    const request = () => w.one("SELECT * FROM business_requests WHERE complaint_id = $1 AND closed_demo IS NULL", c.id);
    assert.equal((await request()).reminders, 1, "one reminder, however often the worker looks");
    assert.match((await w.toCustomer(c.id)).at(-1)!, /still waiting on Shop One.*reminded/);
    await w.advanceClock(w.web, "j", 48); await w.run(c.id);
    assert.ok((await request()).escalated_demo);
    assert.match((await w.toCustomer(c.id)).at(-1)!, /escalated.*still waiting on Shop One.*Nothing has been approved/);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    assert.equal((await w.provider.ledger(c.orderId)).length, 0, "silence never approves anything");
    await w.approve(c.id); await w.run(c.id);
    assert.equal(await w.status(c.id), "FOLLOWING_UP");
    assert.equal(await request(), undefined, "chasing stops once they respond");
    assert.equal((await w.viewCase(w.web, "cu1", c.id))!.waitingOn, "the courier or payment provider");
  });
  test("clock jumps ten days at once: escalated straight away, no pile of reminders", async () => {
    const c = await w.newCase({ status: "DELIVERED", otpVerified: true, address: "Flat 4B, Rose Court, 560034" }); await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW");
    await w.advanceClock(w.web, "j", 240); await w.run(c.id);
    const r = await w.one("SELECT * FROM business_requests WHERE complaint_id = $1", c.id);
    assert.ok(r.escalated_demo); assert.equal(r.reminders, 0);
    assert.equal((await w.toCustomer(c.id)).filter((m) => /hasn't responded/.test(m)).length, 1);
  });
  test("'the business has seen this' appears only after someone there acknowledges it", async () => {
    const c = await w.newCase(); await w.run(c.id);
    assert.equal((await w.viewCase(w.web, "cu1", c.id))!.seenByBusiness, false);
    assert.equal(await refusedWith(w.acknowledge(w.web, "m2", c.id)), "CW002");
    await w.acknowledge(w.web, "s1", c.id);
    assert.equal((await w.viewCase(w.web, "cu1", c.id))!.seenByBusiness, true);
  });
});

describe("4. each case keeps the policy it was opened under", () => {
  test("a stricter or looser new policy doesn't touch open cases, and new cases use it", async () => {
    const old = await w.newCase();
    const before = await w.one("SELECT * FROM case_policies WHERE complaint_id = $1", old.id);
    await w.publishPolicy(w.web, "m1", "b1", { ...policy, auto: { refund: { max_amount: 5000 } } });
    const fresh = await w.newCase();
    await w.run(old.id); await w.run(fresh.id);
    assert.equal(await w.status(old.id), "AWAITING_APPROVAL", "the old case still needs approval");
    assert.equal(await w.status(fresh.id), "FOLLOWING_UP", "the new policy allows this refund by itself");
    const kept = await w.one("SELECT * FROM case_policies WHERE complaint_id = $1", old.id), newer = await w.one("SELECT * FROM case_policies WHERE complaint_id = $1", fresh.id);
    assert.deepEqual(kept, before); assert.equal(newer.version, kept.version + 1); assert.notEqual(newer.sha256, kept.sha256);
    assert.match((await w.proposal(old.id)).reasoning, new RegExp(`Policy version ${kept.version},`));
    await w.publishPolicy(w.web, "m1", "b1", policy);
  });
  test("the saved copy can't be edited, even by the database owner's login", async () => {
    const c = await w.newCase();
    assert.equal(await refusedWith(w.admin.query("UPDATE caseward.case_policies SET contents = '{}' WHERE complaint_id = $1", [c.id])), "CW004");
    assert.equal(await refusedWith(w.admin.query("DELETE FROM caseward.case_policies WHERE complaint_id = $1", [c.id])), "CW004");
    assert.equal(await refusedWith(w.admin.query("UPDATE caseward.policies SET contents = '{}'")), "CW004");
    assert.equal((await w.one("SELECT sha256 = encode(sha256(convert_to(contents::text, 'UTF8')), 'hex') AS ok FROM case_policies WHERE complaint_id = $1", c.id)).ok, true);
  });
  test("only a manager can publish a policy", async () => { assert.equal(await refusedWith(w.publishPolicy(w.web, "s1", "b1", policy)), "CW002"); });
});

describe("the rest of the lifecycle", () => {
  const settled = async () => { const c = await w.newCase(); await w.run(c.id); await w.approve(c.id); await w.run(c.id); await w.provider.control("settle", { orderId: c.orderId }); await w.run(c.id); return c; };
  test("a silent customer becomes UNCONFIRMED, not resolved, and can still answer", async () => {
    const c = await settled();
    await w.advanceClock(w.web, "j", 169); await w.run(c.id);
    assert.equal(await w.status(c.id), "UNCONFIRMED");
    await w.answerOutcome(w.web, "cu1", c.id, "fixed"); await w.run(c.id);
    assert.equal(await w.status(c.id), "RESOLVED");
  });
  test("'not fixed' reopens the case, and no second refund is sent", async () => {
    const c = await settled();
    await w.answerOutcome(w.web, "cu1", c.id, "not_fixed"); await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW");
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
    assert.equal((await w.one("SELECT round FROM complaints WHERE id = $1", c.id)).round, 2);
  });
  test("a promise passes its date: marked missed, handed to a person, and still recorded if it completes late", async () => {
    const c = await w.newCase(); await w.run(c.id); await w.approve(c.id); await w.run(c.id);
    await w.advanceClock(w.web, "j", 73); await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW");
    assert.equal((await w.one("SELECT status FROM commitments WHERE complaint_id = $1", c.id)).status, "MISSED");
    await w.provider.control("settle", { orderId: c.orderId });
    await new Promise((r) => setTimeout(r, 10)); await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_CUSTOMER");
    assert.equal((await w.one("SELECT status FROM commitments WHERE complaint_id = $1", c.id)).status, "MISSED", "late is still late");
  });
  test("courier trace the policy allows, then a refund that still needs approval", async () => {
    const c = await w.newCase({ status: "IN_TRANSIT" }); await w.run(c.id);
    assert.equal(await w.status(c.id), "FOLLOWING_UP");
    await w.provider.control("settle", { orderId: c.orderId, result: { outcome: "lost" } }); await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    assert.equal((await w.proposal(c.id)).kind, "refund");
  });
  test("a question to the customer, and their answer", async () => {
    const c = await w.newCase({ status: "DELIVERED", address: "Flat 4B, Rose Court, 560034", leftWith: "neighbour" }); await w.run(c.id);
    assert.equal(await w.status(c.id), "NEEDS_INFO");
    assert.equal((await w.viewCase(w.web, "cu1", c.id))!.waitingOn, "the customer");
    await w.customerReply(w.web, "cu1", c.id, "I asked. They never had it."); await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
  });
  test("a question nobody answers goes to a person", async () => {
    const c = await w.newCase({ status: "DELIVERED", address: "Flat 4B, Rose Court, 560034", leftWith: "neighbour" }); await w.run(c.id);
    await w.advanceClock(w.web, "j", 169); await w.run(c.id);
    assert.equal(await w.status(c.id), "HUMAN_REVIEW");
  });
  test("courier system down: recorded as unavailable, nothing guessed", async () => {
    await w.provider.mode({ courierDown: true });
    const c = await w.newCase(); await w.run(c.id); await w.provider.mode({ courierDown: false });
    assert.equal(await w.status(c.id), "HUMAN_REVIEW");
    assert.equal((await w.one("SELECT outcome FROM evidence WHERE complaint_id = $1 AND source = 'courier_scans'", c.id)).outcome, "unavailable");
    await w.decideCase(w.web, "s1", c.id, await w.evidenceVersion(c.id), "reinvestigate", "Courier is back"); await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
  });
  test("a person suggests a refund, and a manager still has to approve it", async () => {
    const c = await w.newCase({ status: "DELIVERED", otpVerified: true, address: "Flat 4B, Rose Court, 560034" }); await w.run(c.id);
    await w.decideCase(w.web, "s1", c.id, await w.evidenceVersion(c.id), "propose_refund", "Third complaint about this driver"); await w.run(c.id);
    assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    assert.equal(await refusedWith(w.approve(c.id, "s1")), "CW002");
    await w.approve(c.id, "m1"); await w.run(c.id);
    assert.equal((await w.provider.ledger(c.orderId)).length, 1);
  });
  test("a decision made on old information is refused", async () => {
    const c = await w.newCase({ status: "DELIVERED", otpVerified: true, address: "Flat 4B, Rose Court, 560034" }); await w.run(c.id);
    const seen = await w.evidenceVersion(c.id);
    await w.customerReply(w.web, "cu1", c.id, "I was abroad that day");
    assert.equal(await refusedWith(w.decideCase(w.web, "m1", c.id, seen, "decline", "Code was used")), "CW001");
  });
});
