// Who holds the authority to send or to confirm, on the database where this runs: every login there, CASEWARD's or not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openClient, openPool } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import { refusedWith, slowly, steps, world, type World } from "./helpers.ts";

const nobody = "00000000-0000-0000-0000-000000000009";
const ready = async (w: World) => { const c = await steps(() => w).approved(); await w.work(c.id); const a = await w.action(c.id); assert.equal(a.status, "INTENDED"); return { ...c, key: a.action_key as string }; };

test("every login on this server: only the dispatcher's can run a sending function, and none but the owner's can write a permission or an action", async (t) => {
  const w = await world({}, undefined, "simulated-neither"); try {
    const functions = (await w.rows("SELECT oid::regprocedure::text AS f FROM pg_proc WHERE pronamespace = 'caseward'::regnamespace AND proname IN ('dispatch_begin', 'dispatch_work', 'claim_send', 'begin_send', 'record_send', 'record_look', 'apply_confirmation', 'dispatch_trouble', 'hand_in_late', 'save_report', 'hold_action')")).map((r) => r.f); assert.equal(functions.length, 11);
    const roles = await w.rows("SELECT rolname AS name, rolsuper AS super, pg_has_role(oid, (SELECT nspowner FROM pg_namespace WHERE nspname = 'caseward'), 'MEMBER') AS owner FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1");
    const other: string[] = []; for (const r of roles) {
      const may = (await w.rows("SELECT f FROM unnest($2::text[]) f WHERE has_function_privilege($1::name, f::regprocedure, 'EXECUTE') AND has_schema_privilege($1::name, 'caseward', 'USAGE')", r.name, functions)).map((x) => x.f), writes = (await w.rows("SELECT x AS t FROM unnest(ARRAY['actions', 'action_outbox', 'send_permits', 'approvals', 'payment_providers', 'runtime_leader']) x WHERE has_schema_privilege($1::name, 'caseward', 'USAGE') AND (has_any_column_privilege($1::name, 'caseward.' || x, 'UPDATE') OR has_table_privilege($1::name, 'caseward.' || x, 'DELETE, TRUNCATE'))", r.name)).map((x) => x.t);
      if (r.super || r.owner) { other.push(r.name); continue; }
      assert.equal(may.length, r.name === "caseward_dispatcher" ? 9 : 0, `${r.name} can run ${may}`); assert.deepEqual(writes, [], `${r.name} can change ${writes}`);
    }
    t.diagnostic(`evidence: ${roles.length} logins and roles checked: ${roles.map((r) => r.name).join(", ")}`); t.diagnostic(`evidence: owner or server administrator, held back by rules inside the database instead: ${other.join(", ")}`);
  } finally { await w.close(); }
});

test("the number of the present lead is not enough: the owner, the worker, the supervisor and a manager still can't get a permission or confirm a refund", async () => {
  const w = await world({}, undefined, "simulated-neither"), parent = openPool(w.supervisorUrl, "test", 1); try {
    const c = await ready(w), epoch = (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, slowly(20_000)])).rows[0].e, begin = `SELECT caseward.begin_send(${epoch}, '${nobody}', $1, 1000, 1000)`;
    for (const url of [w.workerUrl, w.supervisorUrl]) { const db = await openClient(url, "test"); try { assert.equal(await refusedWith(db.query(begin, [c.key])), "42501"); assert.equal(await refusedWith(db.query("UPDATE caseward.actions SET status = 'CONFIRMED' WHERE action_key = $1", [c.key])), "42501"); } finally { await db.end(); } }
    assert.equal(await refusedWith(w.as(w.web, "m1", (db) => db.query(begin, [c.key]))), "42501");
    // The owner can run the functions, so the rules themselves must refuse
    await w.admin.query("SELECT caseward.claim_send($1, $2, 'simulated-neither')", [epoch, c.key]); assert.equal(await refusedWith(w.admin.query(begin, [c.key])), "CW002");
    assert.equal(await refusedWith(w.admin.query("INSERT INTO caseward.send_permits (action_key, once, provider, account, repeat_protected, provider_key, fingerprint, leader_epoch, holder) VALUES ($1, 'x', 'simulated', 'demo', true, 'x', 'x', $2, $3)", [c.key, epoch, nobody])), "CW002");
    assert.equal((await w.rows("SELECT 1 FROM send_permits")).length, 0); assert.deepEqual(await w.provider.count(c.orderId), { requests: 0, refunds: 0 }); assert.equal((await w.action(c.id)).status, "INTENDED");
  } finally { await parent.end(); await w.close(); }
});

test("a dispatcher whose lead has passed on can't do anything more, and neither can another one under the same lead speak for it", async () => {
  const w = await world({}, undefined, "simulated-neither"), parent = openPool(w.supervisorUrl, "test", 1), db = await openClient(w.dispatcherUrl, "old-dispatcher"); await db.query("SET search_path = caseward"); try {
    const c = await ready(w), lead = async () => (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, slowly(20_000)])).rows[0].e as string, me = "00000000-0000-0000-0000-000000000001";
    const old = await lead(), begin = (e: string, who = me) => db.query("SELECT * FROM begin_send($1, $2, $3, 2000, 2000)", [e, who, c.key]); assert.equal((await db.query("SELECT claim_send($1, $2, 'simulated-neither') AS yes", [old, c.key])).rows[0].yes, true);
    await parent.query("SELECT caseward.leave_lead($1)", [old]); const now = await lead(); assert.notEqual(now, old);
    for (const call of [`dispatch_begin(${old}, '${me}', 'simulated-neither', '{1}', 5)`, `dispatch_work(${old}, '${me}', 'simulated-neither')`, `claim_send(${old}, '${c.key}', 'simulated-neither')`, `begin_send(${old}, '${me}', '${c.key}', 2000, 2000)`, `record_look(${old}, '${c.key}', 'found', 'X', true, NULL, '', '{1}', 5, 1)`, `dispatch_trouble(${old}, '${c.key}', '{1}', 5)`]) assert.equal(await refusedWith(db.query(`SELECT ${call}`)), "CW003", call);
    assert.equal((await begin(now)).rows[0].stopped, "not_claimed", "a claim made under an earlier lead counts for nothing");
    await db.query("SELECT claim_send($1, $2, 'simulated-neither')", [now, c.key]); const permit = (await begin(now)).rows[0].permit; assert.ok(permit); assert.equal((await begin(now)).rows[0].permit, null, "one permission, not two");
    const say = (e: string, who: string, how: string) => refusedWith(db.query("SELECT record_send($1, $2, $3, $4, 'X', false, NULL, '', '{1}', 5)", [e, who, permit, how])); assert.equal(await say(now, nobody, "never_left"), "CW003"); assert.equal(await say(now, nobody, "accepted"), "CW003"); assert.equal(await say(old, me, "accepted"), "CW003");
    assert.equal((await w.action(c.id)).status, "SENDING"); assert.equal(await say(now, me, "unclear"), "accepted"); assert.equal((await w.action(c.id)).status, "UNKNOWN"); await db.query("SELECT claim_send($1, $2, 'simulated-neither')", [now, c.key]); assert.equal((await begin(now)).rows[0].stopped, "never_again"); assert.equal((await w.action(c.id)).status, "UNKNOWN");
  } finally { await db.end(); await parent.end(); await w.close(); }
});

test("new evidence in the last moment, after the permission was saved: it can't be recalled, one request leaves, and the managers are told", async (t) => {
  const w = await world({}, undefined, "simulated-neither"); try {
    const c = await ready(w); await w.dispatch({ onlyCase: c.id, reached: async (p) => { if (p === "permitted") await w.customerReply(w.web, "cu1", c.id, "Wait, it has come"); } }); await w.run(c.id); const n = await w.provider.count(c.orderId); t.diagnostic(`evidence: requests ${n.requests}, refunds ${n.refunds}`);
    assert.deepEqual(n, { requests: 1, refunds: 1 }); assert.ok((await w.rows("SELECT 1 FROM messages WHERE complaint_id = $1 AND audience = 'managers' AND body LIKE '%can''t be recalled%'", c.id)).length === 1);
  } finally { await w.close(); }
});
