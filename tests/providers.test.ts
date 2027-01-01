// What happens when nobody can say whether a refund was made, for each kind of provider. "requests" and "refunds" are the provider's own count.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { paymentsClient } from "../src/dispatch/payments.ts";
import { cannotRunHosted, leadAndDispatch, moment, parallel, refusedWith, startDispatcher, startProvider, steps, until, world, type Kind, type World } from "./helpers.ts";

const once = { requests: 1, refunds: 1 }, normal = { loseReply: false, executeAfterMs: 0, hideRecords: false, down: false, reject: false };
const said = (finding: "carried_out" | "not_carried_out" | "settled_directly", o = {}) => ({ finding, reference: "TICKET-9", toldBy: "Provider support", toldAt: new Date(), statement: "They looked it up", ...o });
/** An approved refund whose first request went wrong in this way. */
const unclear = async (w: World, mode: object) => {
  const c = await steps(() => w).approved(); await w.work(c.id); await w.provider.mode(mode); await w.dispatch({ onlyCase: c.id }); await w.provider.mode({ ...normal, ...("hideRecords" in mode ? { hideRecords: true } : {}) });
  const a = await w.action(c.id); assert.equal(a.status, "UNKNOWN"); return { ...c, key: a.action_key as string };
};
const state = async (w: World, id: string) => [(await w.action(id)).status, await w.status(id)];
const keysSent = async (w: World, orderId: string) => new Set((await w.provider.control("ledger")).log.map((r: any) => r.request).filter((k: string) => k.endsWith(`:${orderId}`))).size;
const held = async (w: World, key: string) => (await w.one("SELECT held FROM action_outbox WHERE action_key = $1", key)).held;
const withKind = (kind: Kind, name: string, tests: (w: () => World) => void) => describe(`${name} (${kind})`, { concurrency: false }, () => { let w: World; before(async () => { w = await world({}, undefined, kind); }); after(() => w?.close()); tests(() => w); });

describe("kinds of provider", { concurrency: parallel }, () => {
  withKind("simulated", "repeat protection and lookup", (w) => {
    test("the reply is lost: the refund is found, not sent again", async () => { const c = await unclear(w(), { loseReply: true }); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), once); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]); });
    test("it acts late: the same request goes again with the same key, and one refund is made", async () => {
      const c = await unclear(w(), { executeAfterMs: 4_000 }); await w().dispatch({ onlyCase: c.id }); await until("a refund", async () => (await w().provider.count(c.orderId)).refunds === 1); await moment(4_200); await w().run(c.id); const n = await w().provider.count(c.orderId);
      assert.equal(n.refunds, 1); assert.ok(n.requests >= 2); assert.equal(await keysSent(w(), c.orderId), 1); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]);
    });
    test("it can't be asked right now: that is not a reason to send again", async () => {
      const c = await unclear(w(), { loseReply: true }); await w().provider.mode({ down: true }); await w().dispatch({ onlyCase: c.id }); await w().dispatch({ onlyCase: c.id }); assert.equal((await w().action(c.id)).status, "UNKNOWN"); await w().provider.mode(normal); assert.deepEqual(await w().provider.count(c.orderId), once); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
    test("its protection has run out: never sent again, a person is told", { skip: cannotRunHosted }, async () => {
      const c = await unclear(w(), { executeAfterMs: 60_000 }), db = await w().admin.connect(); try { await db.query("BEGIN"); await db.query("SET LOCAL session_replication_role = replica"); await db.query("UPDATE caseward.send_permits SET started_real = started_real - interval '25 hours' WHERE action_key = $1", [c.key]); await db.query("COMMIT"); } finally { db.release(); }
      for (let i = 0; i < 3; i++) await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), { requests: 1, refunds: 0 }); assert.equal(await held(w(), c.key), "already_used"); assert.deepEqual(await state(w(), c.id), ["UNKNOWN", "HUMAN_REVIEW"]);
    });
    test("the same key with a different amount is turned down, and never counted as done", async () => {
      const r = { key: "K:changed", kind: "refund", orderId: "changed", amount: 10, currency: "INR" }, { payments } = w().provider; assert.equal((await payments.send(r, () => true)).how, "accepted"); assert.equal((await payments.send({ ...r, amount: 20 }, () => true)).how, "unclear"); assert.equal((await w().provider.ledger("changed")).length, 1);
    });
    test("an answer about something else is never taken as this refund", async () => {
      const r = { key: "K:1", kind: "refund", orderId: "one", amount: 10, currency: "INR" }, good = { ...r, ref: "X", status: "accepted" }; let found: object = good;
      const server = createServer((_, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ found }))); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      try { const other = paymentsClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "x"); assert.equal((await other.send(r, () => true)).how, "accepted"); for (const change of [{ key: "K:2" }, { orderId: "two" }, { amount: 20 }, { kind: "replacement" }, { ref: "" }, { status: "pending" }]) { found = { ...good, ...change }; assert.equal((await other.send(r, () => true)).how, "unclear", JSON.stringify(change)); } } finally { server.close(); }
    });
    test("asking turns up a record under our key, but for another order, amount or kind: it is never taken as this refund", async () => {
      const r = { key: "K:1", kind: "refund", orderId: "one", amount: 10, currency: "INR" }, good = { ...r, ref: "X", status: "settled" }; let found: object = good;
      const server = createServer((_, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ found }))); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      try {
        const other = paymentsClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "x"); assert.equal((await other.find(r)).how, "found"); for (const change of [{ key: "K:2" }, { orderId: "two" }, { amount: 20 }, { kind: "replacement" }]) { found = { ...good, ...change }; assert.equal((await other.find(r)).how, "unavailable", JSON.stringify(change)); }
        // And all the way through: a partial refund on the provider's side doesn't complete this one
        const c = await unclear(w(), { loseReply: true }), a = await w().action(c.id); found = { ref: `X-${c.id}`, status: "settled", key: a.provider_key, kind: "refund", orderId: c.orderId, amount: 1 }; for (let i = 0; i < 2; i++) await w().dispatch({ onlyCase: c.id, payments: { ...w().provider.payments, find: other.find } });
        assert.equal((await w().action(c.id)).status, "UNKNOWN"); await w().run(c.id); assert.deepEqual([(await w().action(c.id)).status, (await w().action(c.id)).provider_ref], ["CONFIRMED", (await w().provider.ledger(c.orderId))[0].ref]);
      } finally { server.close(); }
    });
    test("killed while asking: the next dispatcher asks again and finishes", async () => {
      const c = await unclear(w(), { loseReply: true }), d = startDispatcher(w(), { killAt: "looked" }); assert.equal(await d.exited, "SIGKILL"); assert.equal((await w().action(c.id)).status, "UNKNOWN");
      await leadAndDispatch(w()); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), once); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]);
    });
  });

  withKind("simulated-keys-only", "repeat protection only", (w) => {
    test("the reply is lost: the same request goes again with the same key, and one refund is made", async () => { const c = await unclear(w(), { loseReply: true }); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), { requests: 2, refunds: 1 }); assert.equal(await keysSent(w(), c.orderId), 1); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]); });
    test("new evidence has arrived meanwhile: not sent again, a person decides", async () => { const c = await unclear(w(), { loseReply: true }); await w().customerReply(w().web, "cu1", c.id, "It came after all"); for (let i = 0; i < 3; i++) await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), once); assert.deepEqual(await state(w(), c.id), ["UNKNOWN", "HUMAN_REVIEW"]); });
  });

  withKind("simulated-lookup-only", "lookup only", (w) => {
    test("a clear answer settles it", async () => { const c = await unclear(w(), { loseReply: true }); await w().run(c.id); assert.deepEqual(await w().provider.count(c.orderId), once); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]); });
    test("'not found' proves nothing: it is never sent again, and a refund that appears later is picked up, even from a person's desk", async () => {
      const c = await unclear(w(), { loseReply: true, hideRecords: true }); for (let i = 0; i < 6; i++) await w().run(c.id);
      assert.deepEqual(await w().provider.count(c.orderId), once, "one request, however often it answers 'not found'"); assert.equal(await held(w(), c.key), "not_settled"); assert.deepEqual(await state(w(), c.id), ["UNKNOWN", "HUMAN_REVIEW"]);
      await w().provider.mode(normal); await w().run(c.id); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
    test("it acts only after answering 'not found'", async () => {
      const c = await unclear(w(), { executeAfterMs: 4_000 }); await w().dispatch({ onlyCase: c.id }); await until("the late refund", async () => (await w().provider.count(c.orderId)).refunds === 1); await w().run(c.id);
      const looks = (await w().rows("SELECT result FROM action_attempts WHERE action_key = $1 AND what = 'lookup' ORDER BY id", c.key)).map((r) => r.result.split(/[: ]/)[0]); assert.equal(looks[0], "not_found"); assert.equal(looks.at(-1), "found");
      assert.deepEqual(await w().provider.count(c.orderId), once); assert.deepEqual(await state(w(), c.id), ["CONFIRMED", "FOLLOWING_UP"]);
    });
    test("a manager was told it didn't happen, and then it did: the provider's own record wins", async () => {
      const c = await unclear(w(), { loseReply: true, hideRecords: true }); for (let i = 0; i < 6; i++) await w().run(c.id); await w().confirmWithProvider(w().web, "m1", c.key, said("not_carried_out")); await w().run(c.id); assert.equal((await w().action(c.id)).status, "NOT_EXECUTED");
      await w().provider.mode(normal); await w().run(c.id); assert.equal((await w().action(c.id)).status, "CONFIRMED"); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
  });

  withKind("simulated-neither", "neither", (w) => {
    test("UNKNOWN lasts: through many rounds, a provider restart and a new dispatcher, nothing is sent again", async () => {
      const c = await unclear(w(), { loseReply: true }); for (let i = 0; i < 5; i++) await w().run(c.id); assert.equal(await held(w(), c.key), "no_proof"); assert.deepEqual(await state(w(), c.id), ["UNKNOWN", "HUMAN_REVIEW"]);
      const d = startDispatcher(w()); await until("another dispatcher", () => d.points().includes("leading")); await moment(500); await d.stop(); assert.deepEqual(await w().provider.count(c.orderId), once); assert.equal((await w().action(c.id)).status, "UNKNOWN"); await leadAndDispatch(w());
    });
    test("switching to another provider doesn't reopen it", async () => {
      const c = await unclear(w(), { loseReply: true }), other = await startProvider(); try { for (let i = 0; i < 3; i++) await w().dispatch({ onlyCase: c.id, provider: other }); await w().run(c.id); assert.deepEqual(await other.count(c.orderId), { requests: 0, refunds: 0 }); assert.equal((await w().action(c.id)).status, "UNKNOWN"); } finally { other.stop(); }
    });
    test("a manager can't settle it without saying what the provider said, and who", async () => {
      const c = await unclear(w(), { loseReply: true }); await w().run(c.id); const { web } = w(), tell = (who: string, o: object, finding: "carried_out" | "not_carried_out" | "settled_directly" = "not_carried_out") => refusedWith(w().confirmWithProvider(web, who, c.key, said(finding, o)));
      for (const o of [{ reference: " " }, { toldBy: "" }, { statement: " " }]) assert.equal(await tell("m1", o), "23514"); assert.equal(await tell("m1", { reference: null }), "23502");
      for (const toldAt of [new Date(Date.now() - 3_600_000), new Date(Date.now() + 3_600_000)]) assert.equal(await tell("m1", { toldAt }), "CW004", "told before the request, or in the future");
      for (const who of ["s1", "m2"]) assert.notEqual(await tell(who, {}), "accepted", who); assert.equal(await tell("m1", {}, "settled_directly"), "CW004");
      for (const choice of ["confirm_not_sent", "propose_refund", "propose_replacement", "decline"]) assert.equal(await refusedWith(w().decideCase(web, "m1", c.id, await w().evidenceVersion(c.id), choice, "I am sure")), "CW004", choice);
      for (const status of ["CONFIRMED", "NOT_EXECUTED"]) assert.equal(await refusedWith(w().admin.query("UPDATE caseward.actions SET status = $2, provider_ref = 'X' WHERE action_key = $1", [c.key, status])), "CW002", "nor can the database's owner, by hand");
      assert.deepEqual(await state(w(), c.id), ["UNKNOWN", "HUMAN_REVIEW"]); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
    test("with the provider's word that it happened, the case goes on, and the record says who said so", async () => {
      const c = await unclear(w(), { loseReply: true }); await w().run(c.id); await w().confirmWithProvider(w().web, "m1", c.key, said("carried_out", { reference: "SIM-REF-1" })); await w().run(c.id);
      assert.equal((await w().action(c.id)).status, "SETTLED"); assert.equal(await w().status(c.id), "AWAITING_CUSTOMER"); const e = await w().one("SELECT payload, visibility FROM evidence WHERE complaint_id = $1 AND source = 'provider_confirmation'", c.id); assert.equal(e.payload.told_by, "Provider support"); assert.equal(e.visibility, "business_only");
      assert.ok((await w().rows("SELECT 1 FROM complaint_events WHERE complaint_id = $1 AND what = 'provider_confirmation' AND actor = 'user:m1'", c.id)).length === 1); assert.equal(await refusedWith(w().admin.query("DELETE FROM caseward.provider_confirmations")), "CW004"); assert.deepEqual(await w().provider.count(c.orderId), once);
    });
    test("with its word that it didn't: no refund from CASEWARD, ever, and the business can settle it directly", async () => {
      const c = await unclear(w(), { executeAfterMs: 600_000 }); await w().run(c.id); await w().confirmWithProvider(w().web, "m1", c.key, said("not_carried_out")); await w().run(c.id); assert.deepEqual(await state(w(), c.id), ["NOT_EXECUTED", "HUMAN_REVIEW"]);
      assert.equal(await refusedWith(w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "propose_refund", "Send it")), "CW004"); await w().confirmWithProvider(w().web, "m1", c.key, said("settled_directly", { reference: "BANK-1", checkedAt: new Date() })); await w().run(c.id);
      assert.deepEqual(await state(w(), c.id), ["SETTLED", "AWAITING_CUSTOMER"]); assert.deepEqual(await w().provider.count(c.orderId), { requests: 1, refunds: 0 });
    });
  });
});
