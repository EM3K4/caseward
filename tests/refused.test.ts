// The provider says no to an approved refund. The customer is told exactly that, and nothing else changes: a person decides what comes next.
// Only the provider's own clear no counts. Every other answer leaves the outcome uncertain, and nobody may call that a refusal.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { paymentsClient, type Payments, type Sent } from "../src/dispatch/payments.ts";
import http from "node:http";
import { parallel, patience, refusedWith, steps, world, type Kind, type World } from "./helpers.ts";

const doubt = /may still|may already|may have gone|can't (yet )?confirm/i;
const told = async (w: World, id: string, audience = "customer") => (await w.rows("SELECT body FROM messages WHERE complaint_id = $1 AND audience = $2 ORDER BY id", id, audience)).map((r) => r.body as string);
const withKind = (kind: Kind, tests: (w: () => World) => void) => describe(`provider "${kind}"`, { concurrency: false }, () => { let w: World; before(async () => { w = await world({}, undefined, kind); }); after(() => w?.close()); tests(() => w); });
/** While the provider is still thinking: a person gets the case, and may act. A worker in a test has no parent, so the lead steps aside for it and is then put back. */
const meanwhile = async (w: World, id: string, act: () => Promise<unknown> = async () => {}) => {
  const lead = (sql: string) => w.admin.query(`UPDATE caseward.runtime_leader SET until_real = ${sql}`); await w.admin.query("UPDATE caseward.complaints SET failures = 99 WHERE id = $1", [id]);
  await lead("clock_timestamp()"); try { await w.work(id); assert.equal(await w.status(id), "HUMAN_REVIEW"); await act(); } finally { await lead("clock_timestamp() + interval '" + 10 * patience + " seconds'"); }
};
/** An address that gives one fixed answer to everything, as the provider or something in front of it might. */
const answers = (status: number, body: string) => new Promise<{ payments: Payments; close: () => void }>((done) => { const s = http.createServer((q, r) => { q.resume().on("end", () => { r.writeHead(status, { "content-type": "application/json" }); r.end(body); }); }); s.listen(0, "127.0.0.1", () => done({ payments: paymentsClient(`http://127.0.0.1:${(s.address() as { port: number }).port}`, "T", 1_000 * patience), close: () => s.close() })); });

describe("the provider refuses a refund", { concurrency: parallel }, () => {
  for (const kind of ["simulated", "simulated-neither"] as const) withKind(kind, (w) => {
    test("the customer is told that it was refused, that no refund was made through it, and that they needn't do anything", async () => {
      const c = await steps(() => w()).approved(); await w().provider.mode({ reject: true }); await w().run(c.id); await w().provider.mode({ reject: false });
      assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["FAILED", "HUMAN_REVIEW"]);
      const about = (await told(w(), c.id)).filter((m) => /refused/.test(m)); assert.equal(about.length, 1, "told once"); assert.equal(about[0], (await told(w(), c.id)).at(-1));
      for (const words of [/payment provider refused the request for a refund of INR 1,499/, /No refund was completed through that request/, /don't need to send another request/, /Shop One/, /stays open and is waiting on them/]) assert.match(about[0]!, words); assert.doesNotMatch(about[0]!, doubt);
      const count = await w().provider.count(c.orderId), permits = (await w().rows("SELECT 1 FROM send_permits s JOIN actions a USING (action_key) WHERE a.complaint_id = $1", c.id)).length; assert.equal(count.refunds, 0); assert.equal(permits, 1);
      // Nothing is sent by itself afterwards, and the customer's own message doesn't change that
      await w().customerReply(w().web, "cu1", c.id, "Please send it again"); for (let i = 0; i < 4; i++) await w().run(c.id);
      assert.deepEqual(await w().provider.count(c.orderId), count); assert.equal((await w().rows("SELECT 1 FROM send_permits s JOIN actions a USING (action_key) WHERE a.complaint_id = $1", c.id)).length, 1); assert.equal(await w().status(c.id), "HUMAN_REVIEW"); assert.equal((await told(w(), c.id)).filter((m) => /refused/.test(m)).length, 1);
      assert.equal(await refusedWith(w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "confirm_not_sent", "Again")), "CW004");
    });
    test("a person already has the case when the refusal comes in: the customer and the business still hear of it", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id);
      const waits: Payments = { ...w().provider.payments, send: async (): Promise<Sent> => { await meanwhile(w(), c.id); return { how: "refused", why: "answered 422" }; } };
      await w().dispatch({ onlyCase: c.id, payments: waits }); await w().work(c.id); assert.equal((await w().action(c.id)).status, "FAILED");
      for (const who of ["customer", "staff"]) assert.equal((await told(w(), c.id, who)).filter((m) => /refused/.test(m)).length, 1, who); assert.match((await told(w(), c.id)).at(-1)!, /stays open and is waiting on them/);
    });
    test("nobody can decline while the request is on its way. Once it was refused they can, and the customer hears both, in that order", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); let early: unknown; const decline = async () => w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "decline", "We won't refund this");
      const waits: Payments = { ...w().provider.payments, send: async (): Promise<Sent> => { await meanwhile(w(), c.id, async () => { early = await refusedWith(decline()); }); return { how: "refused", why: "answered 422" }; } };
      await w().dispatch({ onlyCase: c.id, payments: waits }); assert.equal(early, "CW004"); await decline(); for (let i = 0; i < 3; i++) await w().run(c.id);
      assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["FAILED", "DECLINED"]); const [refusal, declined] = (await told(w(), c.id)).slice(-2);
      assert.match(refusal!, /refused.*No refund was completed through that request/); assert.match(declined!, /decided not to go ahead/); assert.doesNotMatch(declined!, doubt);
    });
    test("the decline is applied just before the refusal is read: the customer still hears of the refusal, and the case isn't reopened", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); const refuses: Payments = { ...w().provider.payments, send: async (): Promise<Sent> => { await meanwhile(w(), c.id); return { how: "refused", why: "answered 422" }; } };
      await w().dispatch({ onlyCase: c.id, payments: refuses }); await w().decideCase(w().web, "m1", c.id, await w().evidenceVersion(c.id), "decline", "We won't refund this"); await w().admin.query("UPDATE caseward.complaints SET status = 'DECLINED' WHERE id = $1", [c.id]); // the moment between the worker's two looks can't be hit on purpose
      assert.equal((await w().rows("SELECT 1 FROM caseward.attention WHERE id = $1", c.id)).length, 1, "the worker is called"); for (let i = 0; i < 3; i++) await w().run(c.id);
      assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["FAILED", "DECLINED"]); const all = await told(w(), c.id), now = all.at(-1)!; assert.match(now, /refused.*No refund was completed through that request/); assert.doesNotMatch(now, /stays open|waiting on/); assert.equal(all.filter((m) => /refused/.test(m)).length, 1);
      assert.equal((await w().rows("SELECT 1 FROM caseward.attention WHERE id = $1", c.id)).length, 0, "nothing is left to do");
    });
  });

  withKind("simulated-neither", (w) => {
    test("any other answer stays uncertain, and nobody calls it a refusal", async () => {
      for (const [status, body] of [[403, "{}"], [404, "{}"], [409, "{}"], [429, "{}"], [500, '{"error":"refused"}'], [503, "{}"], [200, '{"status":"refused"}'], [200, "refused"]] as [number, string][]) {
        const c = await steps(() => w()).approved(), to = await answers(status, body); await w().work(c.id); try { await w().dispatch({ onlyCase: c.id, payments: to.payments }); } finally { to.close(); } await w().work(c.id);
        assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["UNKNOWN", "HUMAN_REVIEW"], `${status} ${body}`); assert.doesNotMatch((await told(w(), c.id)).concat(await told(w(), c.id, "staff")).join("\n"), /refused|No refund was completed/, `${status} ${body}`);
        assert.equal((await w().viewCase(w().web, "cu1", c.id))!.outcomeUncertain, true);
      }
    });
    test("the courier refuses a trace: the customer is told, and nobody mentions money", async () => {
      const c = await w().newCase({ status: "IN_TRANSIT" }); await w().provider.mode({ reject: true }); await w().run(c.id); await w().provider.mode({ reject: false });
      assert.match((await told(w(), c.id)).at(-1)!, /courier refused the request/); assert.doesNotMatch((await told(w(), c.id)).join("\n"), /refund|payment|money|paid/i);
    });
  });

  withKind("simulated-keys-only", (w) => {
    test("the first request was unclear and the repeat is refused: it stays uncertain, because the first may have gone through", async () => {
      const c = await steps(() => w()).approved(); await w().work(c.id); let n = 0; const payments: Payments = { ...w().provider.payments, send: async (): Promise<Sent> => (++n === 1 ? { how: "unclear", why: "no full answer" } : { how: "refused", why: "answered 422" }) };
      for (let i = 0; i < 10; i++) { await w().dispatch({ onlyCase: c.id, payments }); await w().work(c.id); }
      assert.ok(n > 1, "it was repeated"); assert.deepEqual([(await w().action(c.id)).status, await w().status(c.id)], ["UNKNOWN", "HUMAN_REVIEW"]); assert.doesNotMatch((await told(w(), c.id)).join("\n"), /refused/);
    });
  });
});
