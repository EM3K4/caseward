// What happens to an answer that arrives too late: its dispatcher was replaced while it held a permission, then woke up, used it, and heard from the provider.
// Before the fix the refund happened, the answer was thrown away, and people were told that it hadn't. Following that, the business would have paid twice, by hand.
// Two rules: what the provider said is never lost, and keeping it never makes anything sendable.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { openClient, openPool } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import { createDispatcher, dispatchPool } from "../src/dispatch/dispatcher.ts";
import type { Payments, Sent } from "../src/dispatch/payments.ts";
import { withLimits } from "../src/run/limits.ts";
import { leadAndDispatch, parallel, refusedWith, startDispatcher, startWorker, steps, until, world, type Kind, type World } from "./helpers.ts";

type Case = { id: string; orderId: string; key: string };
const once = { requests: 1, refunds: 1 }, none = { requests: 0, refunds: 0 };
/** Nobody may be told any of this while a request may still have gone through. */
const falseComfort = /did not go through|was not carried out|nothing (has been|was) (approved or )?sent|settle it with the provider directly/i;

/** A dispatcher held up with a permission in its hand, while another program takes the lead. wake() lets it carry on and waits until it ends. */
async function heldUp(w: World, c: { id: string }, payments: Payments = w.provider.payments, o: { breakOnce?: boolean } = {}) {
  const parent = openPool(w.supervisorUrl, "old-parent", 1), pool = dispatchPool(w.dispatcherUrl, withLimits({ database: 20_000 })), log: string[] = [];
  let broken = false; const query = pool.query.bind(pool) as any;
  (pool as any).query = (sql: string, values: unknown[]) => { if (o.breakOnce && !broken && sql.includes("hand_in_late")) { broken = true; return Promise.reject(Object.assign(new Error("cut"), { code: "ECONNRESET" })); } return query(sql, values); };
  const epoch = (await parent.query("SELECT caseward.lead('old', $1, 600000) AS e", [programVersion])).rows[0].e as string;
  let wakeUp = () => {}, arrived = () => {}; const woken = new Promise<void>((r) => { wakeUp = r; }), holds = new Promise<void>((r) => { arrived = r; });
  const d = createDispatcher({ pool, epoch, provider: w.provider.name, payments, limits: withLimits({ send: 10_000, permit: 10_000, dispatch: 20, check: 20 }), leading: () => true, log: (l) => log.push(l), onlyCase: c.id, inTime: () => true, reached: async (p) => { if (p === "permitted") { arrived(); await woken; } } });
  await d.begin(); const ended = d.run(); await holds; await parent.query("SELECT caseward.leave_lead($1)", [epoch]); await parent.end(); // the hosted database allows few connections
  return { epoch, log, wake: async () => { wakeUp(); await ended; await pool.end(); } };
}
/** An approved refund whose dispatcher was replaced before it could send. A person has the case. */
async function replaced(w: World, payments?: Payments, o = {}) {
  const c = await steps(() => w).approved(); await w.work(c.id); const old = await heldUp(w, c, payments, o); await w.run(c.id);
  const a = await w.action(c.id); assert.equal(a.status, "UNKNOWN"); return { ...c, key: a.action_key as string, old };
}
const answering = (w: World, sent: Sent): Payments => ({ ...w.provider.payments, send: async () => sent });
const lateEvidence = (w: World, id: string) => w.rows("SELECT * FROM evidence WHERE complaint_id = $1 AND source = 'late_answer' ORDER BY id", id);
const told = async (w: World, id: string, audience = "staff") => (await w.rows("SELECT body FROM messages WHERE complaint_id = $1 AND audience = $2 ORDER BY id", id, audience)).map((r) => r.body as string);
const last = async (w: World, id: string, audience = "staff") => (await told(w, id, audience)).at(-1) ?? "";
const said = (finding: "carried_out" | "not_carried_out" | "settled_directly", o = {}) => ({ finding, reference: "TICKET-9", toldBy: "Provider support", toldAt: new Date(), statement: "They looked it up", ...o });
const notCarriedOut = async (w: World, c: Case) => { await w.confirmWithProvider(w.web, "m1", c.key, said("not_carried_out")); await w.run(c.id); assert.equal((await w.action(c.id)).status, "NOT_EXECUTED"); };
/** Everything that decides whether something may be sent, and where the case stands. */
const standing = (w: World, c: Case) => w.one(`SELECT (SELECT jsonb_agg(to_jsonb(a)) FROM actions a WHERE action_key = $2) AS action, (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM send_permits s WHERE action_key = $2) AS permits,
  (SELECT jsonb_agg(to_jsonb(o) - ARRAY['news', 'next_real', 'tries']) FROM action_outbox o WHERE action_key = $2) AS outbox, (SELECT jsonb_build_object('status', status, 'round', round) FROM complaints WHERE id = $1) AS complaint,
  (SELECT count(*) FROM proposals WHERE complaint_id = $1) AS proposals, (SELECT count(*) FROM approvals WHERE complaint_id = $1) AS approvals, order_closed($3) AS closed`, c.id, c.key, c.orderId);
/** Nobody can get anything more sent for this order, however they try. */
async function stillClosed(w: World, c: Case, count: { requests: number; refunds: number }) {
  for (const choice of ["confirm_not_sent", "propose_refund", "propose_replacement"]) assert.equal(await refusedWith(w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), choice, "Send it again")), "CW004", choice);
  for (let i = 0; i < 3; i++) await w.run(c.id);
  assert.deepEqual(await w.provider.count(c.orderId), count); assert.equal((await w.rows("SELECT 1 FROM send_permits WHERE action_key = $1", c.key)).length, 1, "no second permission");
}
const withKind = (kind: Kind, name: string, tests: (w: () => World) => void) => describe(name, { concurrency: false }, () => { let w: World; before(async () => { w = await world({}, undefined, kind); }); after(() => w?.close()); tests(() => w); });

describe("an answer that arrives too late", { concurrency: parallel }, () => {
  withKind("simulated-neither", "a provider that can't be asked: what people are told", (w) => {
    test("it was accepted, while nobody knows the outcome: kept as evidence, the business is alerted, the customer is told", async () => {
      const c = await replaced(w()); const before = await standing(w(), c); await c.old.wake(); assert.deepEqual(await w().provider.count(c.orderId), once);
      const [e, more] = await lateEvidence(w(), c.id); assert.ok(e, "what the provider said is on record"); assert.equal(more, undefined);
      const ref = (await w().provider.ledger(c.orderId))[0].ref; assert.deepEqual([e.payload.answer, e.payload.ref, e.payload.record_said, e.visibility], ["accepted", ref, "UNKNOWN", "business_only"]);
      assert.ok(await w().needsAttention(c.id)); await w().run(c.id); assert.deepEqual(await standing(w(), c), before, "nothing but the evidence has changed");
      const staff = await last(w(), c.id), customer = await last(w(), c.id, "customer");
      assert.match(staff, new RegExp(`accepted.*${ref}`)); assert.match(staff, /don't arrange it another way/i); assert.match(customer, /accepted/); assert.match(customer, /don't need to do anything/); assert.ok(!customer.includes(ref));
      assert.equal(await w().needsAttention(c.id), false); await stillClosed(w(), c, once);
    });
    test("it was accepted, after a manager recorded that it didn't happen: both reports stay, with their times, and the contradiction is explained", async () => {
      const c = await replaced(w()); await notCarriedOut(w(), c); const before = await standing(w(), c); assert.doesNotMatch((await told(w(), c.id, "customer")).join("\n"), falseComfort); assert.doesNotMatch((await told(w(), c.id)).join("\n"), falseComfort);
      await c.old.wake(); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), once); assert.deepEqual(await standing(w(), c), before);
      const [e] = await lateEvidence(w(), c.id); assert.equal(e.payload.record_said, "NOT_EXECUTED"); const seen = (await w().viewCase(w().web, "m1", c.id))!.evidence.filter((x: any) => ["provider_confirmation", "late_answer"].includes(x.source));
      assert.deepEqual(seen.map((x: any) => x.payload.finding ?? x.payload.answer), ["not_carried_out", "accepted"]); assert.ok(Date.parse(seen[0].payload.told_at) < Date.parse(seen[1].payload.answered_at) && Date.parse(seen[1].payload.answered_at) <= Date.parse(seen[1].payload.received_at));
      const staff = await last(w(), c.id), customer = await last(w(), c.id, "customer");
      assert.match(staff, /disagree/); assert.match(staff, /TICKET-9/); assert.match(staff, new RegExp(e.payload.ref)); assert.match(staff, /don't arrange it another way/i); assert.equal(staff.match(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g)?.length, 2, staff);
      assert.match(customer, /earlier/i); assert.match(customer, /accepted/); assert.match(customer, /don't need to do anything/); await stillClosed(w(), c, once);

      // The manager checks again, and the record can be put right without pretending that the business paid
      await w().confirmWithProvider(w().web, "m1", c.key, said("carried_out", { reference: e.payload.ref, statement: "They now show it" })); await w().run(c.id);
      assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["SETTLED", "AWAITING_CUSTOMER"]); assert.match(await last(w(), c.id, "customer"), /checked with the payment provider, which reports .* as complete/); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
    test("a correction must be newer than what it corrects", async () => {
      const c = await replaced(w()); const early = new Date(); await new Promise((r) => setTimeout(r, 20)); await notCarriedOut(w(), c); await c.old.wake();
      assert.equal(await refusedWith(w().confirmWithProvider(w().web, "m1", c.key, said("carried_out", { toldAt: early }))), "CW004");
    });
    for (const [name, sent] of [["the provider refused it", { how: "refused", why: "answered 422" }], ["nothing was sent after all", { how: "never_left", why: "connection refused" }], ["it was sent, and the answer was unclear", { how: "unclear", why: "no full answer" }]] as [string, Sent][]) test(`${name}: kept as evidence, and it gives nobody permission to send`, async () => {
      for (const settledFirst of [false, true]) {
        const c = await replaced(w(), answering(w(), sent)); if (settledFirst) await notCarriedOut(w(), c); const before = await standing(w(), c); await c.old.wake();
        assert.deepEqual((await lateEvidence(w(), c.id)).map((e) => e.payload.answer), [sent.how]); await w().run(c.id); assert.deepEqual(await standing(w(), c), before); assert.ok(before.closed);
        if (sent.how !== "unclear") assert.match(await last(w(), c.id), /won't send/); else if (settledFirst) assert.match(await last(w(), c.id), /after that|may have gone through/);
        await stillClosed(w(), c, none);
      }
    });
    // A request that is known never to have been sent. "It may still go through" is then wrong, for everyone and everywhere
    const unsent: Sent = { how: "never_left", why: "connection refused" }, stillMay = /may still|may already|may have gone|can't confirm|can't yet confirm/i, neverSent = /never sent/;
    for (const settledFirst of [false, true]) test(`nothing was sent after all, ${settledFirst ? "after a manager recorded that it didn't happen" : "while nobody knows the outcome"}: the customer is told, once, and nothing may be sent`, async () => {
      const c = await replaced(w(), answering(w(), unsent)); if (settledFirst) await notCarriedOut(w(), c); const before = await standing(w(), c), view = async (who: string) => (await w().viewCase(w().web, who, c.id))!; assert.equal((await view("cu1")).outcomeUncertain, true, "until the answer arrives");
      await c.old.wake(); await w().run(c.id); await w().run(c.id); assert.deepEqual(await standing(w(), c), before, "nothing but the evidence has changed");
      const about = (await told(w(), c.id, "customer")).filter((m) => neverSent.test(m)); assert.equal(about.length, 1, "told once"); assert.equal(about[0], await last(w(), c.id, "customer"));
      assert.match(about[0]!, /refund of INR 1,499/); assert.match(about[0]!, /can't go through later/); assert.match(about[0]!, /don't need to do anything/); assert.match(about[0]!, /stays open and is waiting on them/); assert.doesNotMatch(about[0]!, stillMay); assert.match(await last(w(), c.id), neverSent);
      for (const who of ["m1", "cu1"]) assert.equal((await view(who)).outcomeUncertain, false, who); assert.equal((await view("cu1")).beforePaying, null);
      // The safety rules stay as they were: a fresh look before paying another way, and nothing more from CASEWARD
      assert.match((await view("m1")).beforePaying, /provider's records/); assert.doesNotMatch((await view("m1")).beforePaying, stillMay); if (settledFirst) assert.equal(await refusedWith(w().confirmWithProvider(w().web, "m1", c.key, said("settled_directly", { reference: `BANK-${c.id}` }))), "CW004");
      await stillClosed(w(), c, none);
    });
    test("nothing was sent after all, and the manager records the provider's word after that: nobody is told again that it may go through", async () => {
      const c = await replaced(w(), answering(w(), unsent)); await c.old.wake(); await w().run(c.id); const before = { staff: (await told(w(), c.id)).length, customer: (await told(w(), c.id, "customer")).length }; await notCarriedOut(w(), c);
      for (const who of ["staff", "customer"] as const) { const since = (await told(w(), c.id, who)).slice(before[who]); assert.equal(since.length, 1, who); assert.match(since[0]!, neverSent); assert.doesNotMatch(since[0]!, stillMay); } await stillClosed(w(), c, none);
    });
    test("nothing was sent after all: reminders and a decision to decline don't bring the doubt back", async () => {
      const c = await replaced(w(), answering(w(), unsent)); await notCarriedOut(w(), c); await c.old.wake(); await w().run(c.id); const before = (await told(w(), c.id, "customer")).length;
      for (let i = 0; i < 2; i++) { await w().advanceClock(w().web, "j", 80); await w().run(c.id); } await w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "decline", "We won't refund this"); await w().run(c.id); assert.equal(await w().status(c.id), "DECLINED");
      const since = (await told(w(), c.id, "customer")).slice(before); assert.ok(since.some((m) => /escalated/.test(m)) && since.some((m) => /decided not to go ahead/.test(m))); assert.doesNotMatch(since.join("\n"), stillMay); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), none);
    });
    test("nothing was sent after all, and the case was declined before we knew: the customer is told, without a promise that it's open", async () => {
      const c = await replaced(w(), answering(w(), unsent)); await notCarriedOut(w(), c); await w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "decline", "We won't refund this"); await w().run(c.id); await c.old.wake(); await w().run(c.id);
      assert.equal(await w().status(c.id), "DECLINED"); const customer = await last(w(), c.id, "customer"); assert.match(customer, neverSent); assert.doesNotMatch(customer, /stays open|waiting on/); assert.deepEqual(await w().provider.count(c.orderId), none);
    });
    // The provider's own clear no. It settles the customer's question too, but it isn't the same as never sent
    const no: Sent = { how: "refused", why: "answered 422" };
    for (const settledFirst of [false, true]) test(`the provider refused it, ${settledFirst ? "after a manager recorded that it didn't happen" : "while nobody knows the outcome"}: the customer is told, once, and nothing may be sent`, async () => {
      const c = await replaced(w(), answering(w(), no)); if (settledFirst) await notCarriedOut(w(), c); const before = await standing(w(), c), view = async (who: string) => (await w().viewCase(w().web, who, c.id))!; assert.doesNotMatch((await told(w(), c.id, "customer")).join("\n"), /refused/, "not before we know");
      await c.old.wake(); await w().run(c.id); await w().run(c.id); assert.deepEqual(await standing(w(), c), before, "nothing but the evidence has changed");
      const about = (await told(w(), c.id, "customer")).filter((m) => /refused/.test(m)); assert.equal(about.length, 1, "told once"); assert.equal(about[0], await last(w(), c.id, "customer"));
      for (const words of [/payment provider refused our earlier request for a refund of INR 1,499/, /No refund was completed through that request/, /don't need to send another request/, /stays open and is waiting on them/]) assert.match(about[0]!, words); assert.doesNotMatch(about[0]!, stillMay); assert.match(await last(w(), c.id), /refused it/);
      assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "customer")).join("\n"), neverSent, "refused isn't the same as never sent");
      for (const who of ["m1", "cu1"]) assert.equal((await view(who)).outcomeUncertain, false, who); assert.equal((await view("cu1")).beforePaying, null);
      assert.match((await view("m1")).beforePaying, /refused.*provider's records/); assert.doesNotMatch((await view("m1")).beforePaying, stillMay); if (settledFirst) assert.equal(await refusedWith(w().confirmWithProvider(w().web, "m1", c.key, said("settled_directly", { reference: `BANK-${c.id}` }))), "CW004");
      await stillClosed(w(), c, none);
    });
    test("the provider refused it, and the manager records the provider's word after that, gets reminders and declines: the doubt doesn't come back", async () => {
      const c = await replaced(w(), answering(w(), no)); await c.old.wake(); await w().run(c.id); const before = { staff: (await told(w(), c.id)).length, customer: (await told(w(), c.id, "customer")).length }; await notCarriedOut(w(), c);
      for (const who of ["staff", "customer"] as const) { const since = (await told(w(), c.id, who)).slice(before[who]); assert.equal(since.length, 1, who); assert.match(since[0]!, /refused/); assert.doesNotMatch(since[0]!, stillMay); }
      for (let i = 0; i < 2; i++) { await w().advanceClock(w().web, "j", 80); await w().run(c.id); } await w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "decline", "We won't refund this"); await w().run(c.id); assert.equal(await w().status(c.id), "DECLINED");
      assert.doesNotMatch((await told(w(), c.id, "customer")).slice(before.customer).join("\n"), stillMay); assert.deepEqual(await w().provider.count(c.orderId), none);
    });
    test("the late answer was unclear: the customer is never told that it was refused, and the doubt stays", async () => {
      const c = await replaced(w(), answering(w(), { how: "unclear", why: "answered 403" })); await notCarriedOut(w(), c); await c.old.wake(); await w().run(c.id);
      assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "customer")).join("\n"), /refused/); assert.equal((await w().viewCase(w().web, "cu1", c.id))!.outcomeUncertain, true); await stillClosed(w(), c, none);
    });
    test("the business has already paid directly: it is warned that the customer may have been paid twice", async () => {
      const c = await replaced(w()); await notCarriedOut(w(), c); await w().confirmWithProvider(w().web, "m1", c.key, said("settled_directly", { reference: "BANK-1", checkedAt: new Date() })); await w().run(c.id); await w().answerOutcome(w().web, "cu1", c.id, "fixed"); await w().run(c.id); assert.equal(await w().status(c.id), "RESOLVED");
      const before = await standing(w(), c); await c.old.wake(); assert.ok(await w().needsAttention(c.id), "even a closed case is looked at again"); await w().run(c.id); assert.deepEqual(await standing(w(), c), before);
      assert.match(await last(w(), c.id), /twice/); assert.match(await last(w(), c.id), /BANK-1/); assert.match(await last(w(), c.id, "customer"), /don't need to do anything/); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
    test("the case has been handed over, twice, and another one is open: the original case receives it, and nothing else changes", async () => {
      const c = await replaced(w()), other = await steps(() => w()).approved(); const owner = async (id: string) => Number((await w().one("SELECT owner_epoch FROM complaints WHERE id = $1", id)).owner_epoch), first = await owner(c.id);
      for (let i = 0; i < 2; i++) await w().work(c.id); assert.ok(await owner(c.id) > first);
      await c.old.wake(); await w().run(c.id); assert.equal((await lateEvidence(w(), c.id)).length, 1); assert.equal((await lateEvidence(w(), other.id)).length, 0); assert.match(await last(w(), c.id), /accepted/);
      await w().run(other.id); assert.deepEqual(await w().provider.count(other.orderId), once, "the other refund goes ahead as usual");
    });
    test("the database can't be reached when it reports: it tries again, and nothing is recorded twice", async () => {
      const c = await replaced(w(), undefined, { breakOnce: true }); await c.old.wake(); assert.equal((await lateEvidence(w(), c.id)).length, 1); assert.ok(c.old.log.some((l) => /evidence/.test(l)), c.old.log.join("\n"));
    });
    test("its dispatcher dies before it can report: the case stays uncertain, and nobody is told otherwise", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); const old = startDispatcher(w(), { killAt: "answered" }); await until("the old dispatcher to die", () => old.child.exitCode !== null || old.child.signalCode !== null);
      await leadAndDispatch(w()); await w().run(c.id); const key = (await w().action(c.id)).action_key, x = { ...c, key }; await notCarriedOut(w(), x);
      assert.deepEqual(await w().provider.count(c.orderId), once, "it did happen, and only the provider knows"); assert.equal((await lateEvidence(w(), c.id)).length, 0);
      const staff = await last(w(), c.id), customer = await last(w(), c.id, "customer"); for (const text of [staff, customer]) { assert.doesNotMatch(text, falseComfort); assert.match(text, /at that time|at the time/); assert.match(text, /may still/); } assert.match(staff, /again before/);
      for (const who of ["m1", "cu1"]) assert.equal((await w().viewCase(w().web, who, c.id))!.outcomeUncertain, true, who);
      // Days go by and the business says nothing: even the reminders mustn't claim that nothing was sent
      const day = async () => { await w().advanceClock(w().web, "j", 80); await w().run(c.id); }; await day(); await day(); const since = await told(w(), c.id, "customer"); assert.ok(since.some((m) => /escalated/.test(m))); assert.doesNotMatch(since.join("\n"), falseComfort); await stillClosed(w(), x, once);
    });
    test("it is handed in before anyone has taken over, or while a manager's record is still waiting: the contradiction still comes to light", async () => {
      const a = await steps(() => w()).approved(); await w().work(a.id); const early = await heldUp(w(), a); await early.wake(); assert.equal((await lateEvidence(w(), a.id))[0]?.payload.record_said, "SENDING"); await w().run(a.id);
      assert.deepEqual([(await w().action(a.id)).status, await w().status(a.id)], ["UNKNOWN", "HUMAN_REVIEW"]); assert.match(await last(w(), a.id), /accepted/); assert.match(await last(w(), a.id, "customer"), /accepted/);
      const c = await replaced(w()); await w().confirmWithProvider(w().web, "m1", c.key, said("not_carried_out")); await c.old.wake(); await w().run(c.id);
      assert.equal((await w().action(c.id)).status, "NOT_EXECUTED"); assert.match(await last(w(), c.id), /disagree/); assert.match(await last(w(), c.id, "customer"), /Earlier/); await stillClosed(w(), c, once);
    });
    test("the business declines the case while the outcome is uncertain: the customer is told that the earlier request may still go through", async () => {
      const c = await replaced(w()); await notCarriedOut(w(), c); await w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "decline", "We won't refund this"); await w().run(c.id); assert.equal(await w().status(c.id), "DECLINED"); assert.match(await last(w(), c.id, "customer"), /may still go through/);
      await c.old.wake(); await w().run(c.id); assert.equal(await w().status(c.id), "DECLINED"); assert.match(await last(w(), c.id), /disagree/); assert.match(await last(w(), c.id, "customer"), /accepted/); assert.doesNotMatch(await last(w(), c.id, "customer"), /stays open/);
    });
    test("the business wants to pay directly while the outcome is uncertain: it must check the provider's records again first", async () => {
      const c = await replaced(w()); const view = async (who: string) => (await w().viewCase(w().web, who, c.id))!; assert.match((await view("m1")).beforePaying, /provider's records/); assert.equal((await view("cu1")).beforePaying, null); await notCarriedOut(w(), c); assert.match((await view("m1")).beforePaying, /provider's records/);
      const pay = async (o: object) => { try { await w().confirmWithProvider(w().web, "m1", c.key, said("settled_directly", { reference: "BANK-2", ...o })); return "accepted"; } catch (e) { return (e as Error).message; } }, old = new Date();
      assert.match(await pay({}), /check the provider's records again/); assert.match(await pay({ checkedAt: new Date(Date.now() - 3_600_000) }), /again/); assert.match(await pay({ checkedAt: new Date(Date.now() + 3_600_000) }), /again/);
      await c.old.wake(); assert.match(await pay({ checkedAt: old }), /again/, "a check made before the late answer no longer counts"); assert.equal(await pay({ checkedAt: new Date() }), "accepted"); await w().run(c.id);
      assert.equal((await w().action(c.id)).status, "SETTLED"); assert.equal((await view("m1")).beforePaying, null); assert.match((await told(w(), c.id)).join("\n"), /twice/); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
  });

  withKind("simulated-neither", "who may hand in an answer, and what that can't do", (w) => {
    const handIn = "SELECT caseward.hand_in_late($1, $2, $3, $4, $5, $6, $7, $8, $9) AS kept";
    const permit = (c: Case) => w().one("SELECT s.id, s.leader_epoch, s.holder, o.request FROM send_permits s JOIN action_outbox o USING (action_key) WHERE s.action_key = $1", c.key);
    const values = (p: any, o: object = {}) => { const v = { epoch: p.leader_epoch, me: p.holder, id: p.id, request: p.request, answer: "accepted", ref: "SIM-LATE", settled: false, why: "", age: 5, ...o }; return Object.values(v); };
    test("only the dispatcher that was given that permission, for that request, once it no longer leads", async () => {
      const c = await replaced(w()), other = await replaced(w()), db = await openClient(w().dispatcherUrl, "test"), p = await permit(c), q = await permit(other), stranger = "00000000-0000-0000-0000-000000000001";
      const wrong: [string, object][] = [["another dispatcher", { me: stranger }], ["nobody", { me: null }], ["another lead", { epoch: Number(p.leader_epoch) + 1 }], ["another permission", { id: q.id }], ["no such permission", { id: 999_999 }], ["another amount", { request: { ...p.request, amount: 1 } }], ["another order", { request: q.request }], ["no request", { request: null }], ["an answer that doesn't exist", { answer: "done" }], ["accepted, but without a reference", { ref: null }]];
      try {
        for (const [name, o] of wrong) assert.match(await refusedWith(db.query(handIn, values(p, o))), /^CW00[234]$/, name);
        for (const url of [w().workerUrl, w().supervisorUrl]) { const x = await openClient(url, "test"); try { assert.equal(await refusedWith(x.query(handIn, values(p))), "42501"); } finally { await x.end(); } }
        assert.equal(await refusedWith(w().as(w().web, "m1", (d) => d.query(handIn, values(p)))), "42501"); assert.equal(await refusedWith(w().admin.query(handIn, values(p))), "CW002", "nor the database's owner");
        for (const sql of ["INSERT INTO caseward.evidence (complaint_id, source, source_kind, payload) VALUES ($1, 'late_answer', 'simulated', '{}')"]) { assert.equal(await refusedWith(db.query(sql, [c.id])), "42501"); assert.equal(await refusedWith(w().admin.query(sql, [c.id])), "CW002"); }
        assert.equal(await refusedWith(w().as(w().web, "m1", (d) => d.query("INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES ($1, 'late_answer', 'business', '{}')", [c.id]))), "CW002");
        assert.equal((await lateEvidence(w(), c.id)).length + (await lateEvidence(w(), other.id)).length, 0, "none of that left anything behind");
      } finally { await db.end(); await c.old.wake(); await other.old.wake(); }
    });
    test("a dispatcher that still leads must use the ordinary way", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); let refused = ""; const db = await openClient(w().dispatcherUrl, "test");
      try { await w().dispatch({ onlyCase: c.id, reached: async (p) => { if (p === "permitted") refused = await refusedWith(db.query(handIn, values(await permit({ ...c, key: (await w().action(c.id)).action_key })))); } }); } finally { await db.end(); }
      assert.equal(refused, "CW004"); assert.equal((await w().action(c.id)).status, "CONFIRMED"); assert.equal((await lateEvidence(w(), c.id)).length, 0);
    });
    test("handed in twice, at the same moment, or changed afterwards: one piece of evidence and one message", async () => {
      const c = await replaced(w()), p = await permit(c), a = await openClient(w().dispatcherUrl, "test"), b = await openClient(w().dispatcherUrl, "test");
      try {
        const both = await Promise.all([a, b].map(async (x) => (await x.query(handIn, values(p))).rows[0].kept)); assert.deepEqual(both.sort(), [false, true]); assert.equal((await a.query(handIn, values(p))).rows[0].kept, false);
        assert.equal(await refusedWith(a.query(handIn, values(p, { answer: "refused", ref: null }))), "CW004", "it can't change its story");
      } finally { await a.end(); await b.end(); }
      await w().run(c.id); await w().run(c.id); const rows = await lateEvidence(w(), c.id); assert.equal(rows.length, 1); assert.equal((await told(w(), c.id)).filter((m) => m.includes("SIM-LATE")).length, 1);
      for (const sql of ["UPDATE caseward.evidence SET payload = '{}' WHERE id = $1", "DELETE FROM caseward.evidence WHERE id = $1"]) assert.equal(await refusedWith(w().admin.query(sql, [rows[0].id])), "CW004");
    });
    test("whatever is handed in, and whatever the record says, nothing becomes sendable", async () => {
      const db = await openClient(w().dispatcherUrl, "test");
      try {
        for (const stage of ["UNKNOWN", "NOT_EXECUTED"]) for (const answer of ["accepted", "refused", "never_left", "unclear"]) {
          const c = await replaced(w()), p = await permit(c); if (stage === "NOT_EXECUTED") await notCarriedOut(w(), c); const before = await standing(w(), c);
          assert.equal((await db.query(handIn, values(p, { answer, ref: answer === "accepted" ? `SIM-${c.id}` : null }))).rows[0].kept, true); assert.deepEqual(await standing(w(), c), before, `${stage}, ${answer}`); await stillClosed(w(), c, none); assert.deepEqual(await standing(w(), c), before, `${stage}, ${answer}, after more rounds`);
        }
      } finally { await db.end(); }
    });
    test("a real provider must protect against repeats: lookup alone isn't enough, because it finds a second refund only after the money has moved", async () => {
      const tried = "Sandbox, 2 January: the same key twice, 8 times at once, and after a lost reply. One refund each time";
      const add = (name: string, kept: string | null, lookup: boolean, tested: string | null = tried) => refusedWith(w().admin.query("INSERT INTO caseward.payment_providers (name, account, simulated, protected_for, lookup, repeats_tried) VALUES ($1, 'x', false, $2::interval, $3, $4)", [name, kept, lookup, tested]));
      for (const [name, kept, lookup] of [["neither", null, false], ["lookup-only", null, true], ["no-time", "0 seconds", true], ["less-than-none", "-1 hour", true]] as const) assert.equal(await add(`real-${name}`, kept, lookup), "23514", name);
      for (const tested of [null, "", "   "]) assert.equal(await add("real-claimed", "24 hours", true, tested), "23514", "a claim isn't enough: someone must have tried it, and written down how");
      assert.equal(await add("real-both", "24 hours", true), "accepted"); assert.equal(await add("real-keys-only", "24 hours", false), "accepted", "lookup is strongly preferred, not required");
      for (const sql of ["UPDATE caseward.payment_providers SET protected_for = NULL WHERE name = 'real-both'", "DELETE FROM caseward.payment_providers WHERE name = 'real-both'"]) assert.equal(await refusedWith(w().admin.query(sql)), "CW004", "nor weakened afterwards");
    });
  });

  withKind("simulated-keys-only", "a provider that protects against repeats, but can't be asked", (w) => {
    test("the first request was refused, but a repeat of it is unclear: nobody is told that it is accounted for", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); const old = await heldUp(w(), c, answering(w(), { how: "refused", why: "answered 422" })); await w().provider.mode({ loseReply: true });
      for (let i = 0; i < 8; i++) await w().dispatch({ onlyCase: c.id }); await old.wake(); await w().run(c.id); await w().provider.mode({ loseReply: false });
      assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["UNKNOWN", "HUMAN_REVIEW"]); assert.equal((await w().provider.count(c.orderId)).refunds, 1, "the repeat did go through"); assert.equal((await lateEvidence(w(), c.id)).length, 1);
      assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "customer")).join("\n"), /accounted for/);
    });
    test("the first request was never sent, but a repeat of it is unclear: nobody is told that nothing was sent", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); const old = await heldUp(w(), c, answering(w(), { how: "never_left", why: "connection refused" })); await w().provider.mode({ loseReply: true });
      for (let i = 0; i < 8; i++) await w().dispatch({ onlyCase: c.id }); await old.wake(); await w().run(c.id); await w().provider.mode({ loseReply: false }); assert.equal((await w().provider.count(c.orderId)).refunds, 1, "the repeat did go through"); assert.equal((await lateEvidence(w(), c.id)).length, 1);
      assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "customer")).join("\n"), /never sent/); assert.equal((await w().viewCase(w().web, "cu1", c.id))!.outcomeUncertain, true);
    });
  });
  withKind("simulated-neither", "a courier trace is not a payment", (w) => {
    test("a late answer about it is kept, and nobody is warned about money", async () => {
      const c = await w().newCase({ status: "IN_TRANSIT" }); await w().work(c.id); assert.equal((await w().action(c.id)).kind, "courier_trace"); const old = await heldUp(w(), c); await w().run(c.id); await old.wake(); await w().run(c.id);
      assert.equal((await lateEvidence(w(), c.id)).length, 1); assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "customer")).join("\n"), /paid|payment|refund/i);
    });
    test("it was never sent: the customer is told so, and still nobody mentions money", async () => {
      const c = await w().newCase({ status: "IN_TRANSIT" }); await w().work(c.id); const old = await heldUp(w(), c, answering(w(), { how: "never_left", why: "connection refused" })); await w().run(c.id); await old.wake(); await w().run(c.id);
      assert.match(await last(w(), c.id, "customer"), /never sent/); assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "customer")).join("\n"), /paid|payment|refund|money/i);
    });
  });
  withKind("simulated", "a provider that protects against repeats and can be asked", (w) => {
    test("an ordinary takeover raises no alarm: the provider's own record settles it, and the late answer agrees", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); const old = await heldUp(w(), c); await w().dispatch({ onlyCase: c.id }); await old.wake(); await w().run(c.id);
      const n = await w().provider.count(c.orderId); assert.equal(n.refunds, 1); assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["CONFIRMED", "FOLLOWING_UP"]); assert.equal((await lateEvidence(w(), c.id)).length, 1);
      assert.deepEqual((await told(w(), c.id)).concat(await told(w(), c.id, "managers")).filter((m) => /late|after all|evidence/i.test(m)), []); const messages = (await told(w(), c.id, "customer")).length; await w().run(c.id); assert.equal((await told(w(), c.id, "customer")).length, messages);
    });
  });
});

test("the real worker and the real program: an old dispatcher in its own process reports after another has taken over", async () => {
  const w = await world({}, undefined, "simulated-neither"), { approved } = steps(() => w), c = await approved(); await w.work(c.id);
  try {
    const old = startDispatcher(w, { pauseAt: "permitted", pastLastCheck: true }); await until("the old dispatcher to hold a permission", () => old.points().at(-1) === "permitted"); old.child.kill("SIGSTOP");
    await leadAndDispatch(w); await w.run(c.id); const key = (await w.action(c.id)).action_key; await notCarriedOut(w, { ...c, key });
    const worker = startWorker(w, undefined); await until("the worker to start", () => worker.points().length > 0); old.child.kill("SIGCONT"); old.child.send("carry on"); await until("the old dispatcher to end", () => old.child.exitCode !== null);
    await until("the worker to tell the business", async () => /disagree/.test(await last(w, c.id))); await worker.stop(); assert.deepEqual(await w.provider.count(c.orderId), once); assert.equal((await w.action(c.id)).status, "NOT_EXECUTED");
  } finally { await w.close(); }
});
