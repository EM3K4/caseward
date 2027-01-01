// Who may send, and what is checked just before. Real processes where a crash matters. "requests" and "refunds" are always the provider's own count.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { openClient, openPool } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import { createDispatcher, dispatchPool } from "../src/dispatch/dispatcher.ts";
import { paymentsClient } from "../src/dispatch/payments.ts";
import { withLimits } from "../src/run/limits.ts";
import { leadAndDispatch, parallel, refusedWith, slowly, startDispatcher, startProgram, steps, until, world, type Kind, type World } from "./helpers.ts";

const none = { requests: 0, refunds: 0 }, once = { requests: 1, refunds: 1 };
const ready = async (w: World) => { const c = await steps(() => w).approved(); await w.work(c.id); const a = await w.action(c.id); assert.equal(a.status, "INTENDED"); return { ...c, key: a.action_key as string }; };
const outbox = (w: World, key: string) => w.one("SELECT * FROM action_outbox WHERE action_key = $1", key);

describe("handing over and checking again", { concurrency: false }, () => {
  let w: World; before(async () => { w = await world({}, undefined, "simulated-neither"); }); after(() => w?.close());

  test("no login but the dispatcher's can take a permission, and that one can do nothing else", async () => {
    const c = await ready(w), tables = ["actions", "action_outbox", "send_permits", "complaints", "evidence", "approvals"];
    for (const [url, mayRun] of [[w.workerUrl, false], [w.supervisorUrl, false], [w.dispatcherUrl, true]] as const) {
      const db = await openClient(url, "test"); await db.query("SET search_path = caseward");
      try {
        for (const call of ["dispatch_begin(0, '00000000-0000-0000-0000-000000000001', 'simulated', '{1}', 5)", "dispatch_work(0, '00000000-0000-0000-0000-000000000001', 'simulated')", `claim_send(0, '${c.key}', 'simulated')`, `begin_send(0, '00000000-0000-0000-0000-000000000001', '${c.key}', 1, 1)`, "record_send(0, '00000000-0000-0000-0000-000000000001', 1, 'never_left', NULL, false, NULL, '', '{1}', 5)", `record_look(0, '${c.key}', 'found', 'X', true, NULL, '', '{1}', 5, 1)`])
          assert.equal(await refusedWith(db.query(`SELECT ${call}`)), mayRun ? "CW003" : "42501", call); // even the dispatcher's needs the number of the present lead
        assert.equal(await refusedWith(db.query("INSERT INTO send_permits (action_key, once, provider, account, repeat_protected, provider_key, fingerprint, leader_epoch) VALUES ($1, 'x', 'simulated', 'demo', true, 'x', 'x', 1)", [c.key])), "42501");
        if (mayRun) for (const t of tables) { assert.equal(await refusedWith(db.query(`SELECT 1 FROM ${t}`)), "42501", t); assert.equal(await refusedWith(db.query(`DELETE FROM ${t}`)), "42501", t); }
      } finally { await db.end(); }
    }
    assert.equal(await refusedWith(w.as(w.web, "m1", (db) => db.query("SELECT begin_send(0, '00000000-0000-0000-0000-000000000001', $1, 1, 1)", [c.key]))), "42501", "nor can a manager's page");
    for (const [status, code] of [["SENDING", "CW002"], ["CONFIRMED", "CW004"], ["SETTLED", "CW004"], ["FAILED", "CW004"]]) assert.equal(await refusedWith(w.admin.query("UPDATE caseward.actions SET status = $2 WHERE action_key = $1", [c.key, status])), code, "nor the database's owner, by hand");
    assert.deepEqual(await w.provider.count(c.orderId), none); await w.run(c.id);
  });

  test("the action and its outbox row are one: both or neither, and one for each proposal", async () => {
    const c = await steps(() => w).approved(), db = await w.admin.connect(), insert = "INSERT INTO caseward.actions (complaint_id, proposal_id) SELECT $1, max(id) FROM caseward.proposals WHERE complaint_id = $1", seen = async () => (await db.query("SELECT (SELECT count(*)::int FROM caseward.actions WHERE complaint_id = $1) AS actions, (SELECT count(*)::int FROM caseward.action_outbox WHERE complaint_id = $1) AS outbox", [c.id])).rows[0];
    try {
      await db.query("BEGIN"); await db.query(insert, [c.id]); assert.deepEqual(await seen(), { actions: 1, outbox: 1 }); await db.query("ROLLBACK"); assert.deepEqual(await seen(), { actions: 0, outbox: 0 });
      const both = await Promise.all([1, 2].map(() => refusedWith(w.admin.query(insert, [c.id])))); assert.deepEqual(both.sort(), ["23505", "accepted"]); assert.deepEqual(await seen(), { actions: 1, outbox: 1 });
    } finally { db.release(); }
  });

  // Each of these happens after approval and after the hand-over, and before anything is sent
  const changes: Record<string, { held: string; sql?: string; act?: (c: { id: string; key: string }) => Promise<unknown>; undo?: string }> = {
    "new evidence arrives": { held: "new_evidence", act: (c) => w.customerReply(w.web, "cu1", c.id, "My neighbour has it") },
    "the approver loses their authority": { held: "not_authorised", sql: "UPDATE users SET active = false WHERE id = 'm1'", undo: "UPDATE users SET active = true WHERE id = 'm1'" },
    "the case's policy is altered": { held: "policy_changed", sql: "UPDATE case_policies SET contents = contents || '{\"confirm_within_hours\": 1}' WHERE complaint_id = $1" },
    "the amount is altered": { held: "request_changed", sql: "UPDATE action_outbox SET request = request || '{\"amount\": 99999}' WHERE complaint_id = $1" },
    "the order's currency is altered": { held: "request_changed", sql: "UPDATE orders SET currency = 'USD' WHERE id = (SELECT order_id FROM complaints WHERE id = $1)" },
    "the approval is withdrawn": { held: "new_evidence", sql: "UPDATE complaints SET evidence_version = evidence_version + 1 WHERE id = $1" },
    "the case moves on": { held: "case_moved", sql: "UPDATE complaints SET status = 'HUMAN_REVIEW' WHERE id = $1" },
  };
  for (const [name, { held, sql, act, undo }] of Object.entries(changes)) test(`${name}: nothing is sent`, async () => {
    const c = await ready(w), by = async (text: string, ...v: unknown[]) => { const db = await w.admin.connect(); try { await db.query("BEGIN"); await db.query("SET LOCAL session_replication_role = replica"); await db.query("SET LOCAL search_path = caseward"); await db.query(text, v); await db.query("COMMIT"); } finally { db.release(); } }; // past every rule, as someone with full access could
    if (act) await act(c); else await by(sql!, ...(sql!.includes("$1") ? [c.id] : []));
    try { await w.dispatch({ onlyCase: c.id }); assert.equal((await w.action(c.id)).status, "CANCELLED"); assert.equal((await outbox(w, c.key)).held, held); } finally { if (undo) await by(undo); }
    assert.deepEqual(await w.provider.count(c.orderId), none); assert.equal((await w.rows("SELECT 1 FROM send_permits WHERE action_key = $1", c.key)).length, 0);
  });
  test("evidence arriving after the claim and before the permission still stops it", async () => {
    const c = await ready(w); await w.dispatch({ onlyCase: c.id, reached: async (p) => { if (p === "claimed") await w.customerReply(w.web, "cu1", c.id, "Wait, it came"); } });
    assert.equal((await outbox(w, c.key)).held, "new_evidence"); assert.deepEqual(await w.provider.count(c.orderId), none);
  });
  test("a provider CASEWARD knows nothing about is never used", async () => { await assert.rejects(w.dispatch({ provider: { ...w.provider, name: "someone-new" as Kind } }), { code: "CW004" }); });
  test("a lead that is about to end is not enough to send", async () => {
    const c = await ready(w); await w.dispatch({ onlyCase: c.id, limits: { send: 60_000 } }); assert.equal((await w.action(c.id)).status, "INTENDED"); assert.deepEqual(await w.provider.count(c.orderId), none); await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), once);
  });
});

describe("several senders at once", { concurrency: parallel }, () => {
  test("three dispatcher processes compete for six refunds: one request each", async () => {
    const w = await world({}, undefined, "simulated-neither"); try {
      const cases: Awaited<ReturnType<typeof ready>>[] = []; for (let i = 0; i < 6; i++) cases.push(await ready(w));
      const all = [1, 2, 3].map(() => startDispatcher(w)); await until("every refund", async () => (await Promise.all(cases.map((c) => w.action(c.id)))).every((a) => a.status === "CONFIRMED"));
      assert.equal(all.filter((d) => d.points().includes("leading")).length, 1); for (const c of cases) assert.deepEqual(await w.provider.count(c.orderId), once); await Promise.all(all.map((d) => d.stop()));
    } finally { await w.close(); }
  });
  test("a second dispatcher under the same lead can't say that the first one's request never left, and then send its own", async (t) => {
    const w = await world({}, undefined, "simulated-neither"), parent = openPool(w.supervisorUrl, "test", 1); try {
      const c = await ready(w), epoch = (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, slowly(20_000)])).rows[0].e, pools = [1, 2].map(() => dispatchPool(w.dispatcherUrl, withLimits()));
      let permitted = () => {}, goOn = () => {}; const holds = new Promise<void>((r) => { permitted = r; }), waits = new Promise<void>((r) => { goOn = r; });
      const make = (pool: (typeof pools)[number], more = {}) => createDispatcher({ pool, epoch, provider: w.provider.name, payments: w.provider.payments, limits: withLimits({ send: slowly(2_000), permit: slowly(2_000), retry: [0] }), leading: () => true, log: () => {}, ...more });
      const first = make(pools[0]!, { reached: async (p: string) => { if (p === "permitted") { permitted(); await waits; } } }), second = make(pools[1]!), working = first.tick(); await holds;
      for (let i = 0; i < 3; i++) await second.tick(); goOn(); await working.catch(() => {}); await Promise.all(pools.map((p) => p.end()));
      const n = await w.provider.count(c.orderId); t.diagnostic(`requests ${n.requests}, refunds ${n.refunds}`); assert.deepEqual(n, once); assert.equal((await w.action(c.id)).status, "CONFIRMED");
    } finally { await parent.end(); await w.close(); }
  });
  test("more waiting than one round can take: everyone still gets a turn, including a new refund behind 24 older ones", async () => {
    const w = await world({}, undefined, "simulated"); try {
      const cases: Awaited<ReturnType<typeof ready>>[] = [], limits = { settling: 0 }, rounds = slowly(2); // a slow server does less in each turn as leader, and the hosted test has only four worker connections, two for each case
      while (cases.length < 24) cases.push(...await Promise.all((parallel === 1 ? [1, 2] : [1, 2, 3, 4]).map(() => ready(w)))); for (let i = 0; i < rounds; i++) await w.dispatch({ limits }); for (const c of cases) assert.equal((await w.action(c.id)).status, "CONFIRMED");
      const late = await ready(w); for (let i = 0; i < rounds; i++) await w.dispatch({ limits }); assert.equal((await w.action(late.id)).status, "CONFIRMED"); for (const c of [...cases, late]) assert.deepEqual(await w.provider.count(c.orderId), once);
    } finally { await w.close(); }
  });
  test("even two that hold the same lead, by some mistake, can't both send", async () => {
    const w = await world({}, undefined, "simulated-neither"), parent = openPool(w.supervisorUrl, "test", 1); try {
      const cases: Awaited<ReturnType<typeof ready>>[] = []; for (let i = 0; i < 4; i++) cases.push(await ready(w));
      const epoch = (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, slowly(20_000)])).rows[0].e, pools = [1, 2, 3].map(() => dispatchPool(w.dispatcherUrl, withLimits()));
      const all = pools.map((pool) => createDispatcher({ pool, epoch, provider: w.provider.name, payments: w.provider.payments, limits: withLimits({ send: slowly(2_000), permit: slowly(2_000), retry: [0] }), leading: () => true, log: () => {} }));
      for (let i = 0; i < 3; i++) await Promise.all(all.map((d) => d.tick())); await Promise.all(pools.map((p) => p.end()));
      for (const c of cases) assert.ok((await w.provider.count(c.orderId)).requests <= 1, "never two"); assert.ok((await w.rows("SELECT 1 FROM send_permits")).length === 4);
    } finally { await parent.end(); await w.close(); }
  });
});

// What must be true after a real kill at each point, for a provider that can be asked and protects against repeats, and for one that does neither
const ends = { "before-claim": [once, once], claimed: [once, once], permitted: [once, none], answered: [once, once], recorded: [once, once] } as const;
describe("the dispatcher is killed", { concurrency: parallel }, () => {
  for (const [nth, kind] of (["simulated", "simulated-neither"] as const).entries()) for (const half of [["before-claim", "claimed"], ["permitted", "answered", "recorded"]] as const) test(`${half.join(", ")}: ${kind}`, async (t) => {
    const w = await world({}, undefined, kind); try {
      for (const point of half) {
        const c = await ready(w), d = startDispatcher(w, { killAt: point }); assert.equal(await d.exited, "SIGKILL");
        await leadAndDispatch(w); for (let i = 0; i < 3; i++) await w.run(c.id);
        const a = await w.action(c.id), n = await w.provider.count(c.orderId), unclear = kind === "simulated-neither" && ["permitted", "answered"].includes(point); t.diagnostic(`killed at ${point}: requests ${n.requests}, refunds ${n.refunds}, ${a.status}`);
        assert.deepEqual(n, ends[point][nth]); assert.equal(a.status, unclear ? "UNKNOWN" : "CONFIRMED"); assert.equal(await w.status(c.id), unclear ? "HUMAN_REVIEW" : "FOLLOWING_UP");
      }
    } finally { await w.close(); }
  });
  test("the whole program is asked to stop while a refund is being sent: it waits for the answer and saves it", async () => {
    const w = await world({}, undefined, "simulated-neither"); try {
      const p = startProgram(w); await p.active(); const c = await w.newCase(); await until("a proposal", steps(() => w).isAt(c.id, "AWAITING_APPROVAL")); await w.provider.mode({ replyAfterMs: 400 }); await w.approve(c.id);
      await until("the refund", async () => (await w.provider.count(c.orderId)).refunds === 1); p.child.kill("SIGTERM"); assert.equal(await p.exited, "0"); assert.equal((await w.action(c.id)).status, "CONFIRMED");
      const again = startProgram(w); await until("the case to go on", steps(() => w).isAt(c.id, "FOLLOWING_UP")); assert.deepEqual(await w.provider.count(c.orderId), once); again.child.kill("SIGTERM"); await again.exited;
    } finally { await w.close(); }
  });
});

describe("one call is at most one request", { concurrency: false }, () => {
  let w: World; before(async () => { w = await world({}, undefined, "simulated-neither"); }); after(() => w?.close());
  for (const [name, mode, refunds] of [["a redirect that asks to send again (307)", { answerWith: 307 }, 0], ["an answer that invites a retry (421)", { answerWith: 421 }, 0], ["a server error (503)", { down: true }, 0], ["a rate limit (429)", { answerWith: 429 }, 0], ["the line drops after the refund", { loseReply: true }, 1], ["no answer in time", { replyAfterMs: slowly(1_500) }, 1]] as const) test(name, async () => {
    const c = await ready(w); await w.provider.mode(mode); await w.dispatch({ onlyCase: c.id, payments: paymentsClient(w.provider.url, w.provider.token, slowly(700)) }); await w.provider.mode({ answerWith: 0, down: false, loseReply: false, replyAfterMs: 0 });
    assert.equal((await w.action(c.id)).status, "UNKNOWN"); for (let i = 0; i < 3; i++) await w.run(c.id);
    assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds }); assert.equal((await w.action(c.id)).status, "UNKNOWN"); assert.equal(await w.status(c.id), "HUMAN_REVIEW");
  });
  test("the connection is refused: nothing left, so the same live dispatcher may try again", async () => {
    const c = await ready(w); await w.dispatch({ onlyCase: c.id, payments: paymentsClient("http://127.0.0.1:1", w.provider.token) }); assert.equal((await w.action(c.id)).status, "INTENDED");
    assert.equal((await w.one("SELECT outcome FROM send_permits WHERE action_key = $1", c.key)).outcome, "never_left"); await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), once);
  });
  test("it was held up too long after the permission: it writes nothing", async () => {
    const c = await ready(w); await w.dispatch({ onlyCase: c.id, inTime: () => false }); assert.deepEqual(await w.provider.count(c.orderId), none); assert.equal((await w.action(c.id)).status, "INTENDED"); await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), once);
  });
  test("refused again and again: a person is told, and may still start afresh, because nothing ever left", async () => {
    const c = await ready(w); for (let i = 0; i < 5; i++) await w.dispatch({ onlyCase: c.id, payments: paymentsClient("http://127.0.0.1:1", w.provider.token) });
    assert.equal((await outbox(w, c.key)).held, "could_not_send"); await w.run(c.id); assert.equal(await w.status(c.id), "HUMAN_REVIEW"); assert.deepEqual(await w.provider.count(c.orderId), none);
    await w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), "propose_refund", "The provider is back"); await w.run(c.id); await w.approve(c.id); await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), once);
  });
});
