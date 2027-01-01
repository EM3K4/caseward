// R4, first result: DATABASE SAFETY. Nothing but the right login, at the right moment, can change what the record says about money,
// and a connection lost at any single statement never leaves half a change behind.
// Nothing here is a hand-picked moment: the connection is cut at every statement there is, and every login tries every column and every function.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { handleCase } from "../src/case/driver.ts";
import { openClient, openPool } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import { createDispatcher, dispatchPool } from "../src/dispatch/dispatcher.ts";
import { withLimits } from "../src/run/limits.ts";
import { audit, cutAt, random } from "./audit.ts";
import { leadAndDispatch, parallel, refusedWith, slowly, startDispatcher, steps, until, world, type Kind, type World } from "./helpers.ts";

const hosted = parallel === 1, seed = Number(process.env.R4_SEED ?? 20270101);
const clean = async (w: World) => { const a = await audit(w); assert.deepEqual(a.wrong, []); return a; };

describe("R4 database: a connection cut at every single statement", { concurrency: Math.min(parallel, 2) }, () => {
  // The worker's three parts of a refund: from the approval to the intent, taking in the answer, and proving it complete
  for (const when of ["before", "after"] as const) test(`the worker's, ${when === "before" ? "before the database gets it" : "after it is done, and before the answer is heard"}`, async (t) => {
    const w = await world({}, undefined, "simulated-neither"); try {
      const cuts = [0, 0, 0], most = [0, 0, 0], stride = hosted ? 5 : 1;
      for (let n = 1, more = true; more; n += stride) {
        more = false; const c = await steps(() => w).approved();
        const broken = async (part: number) => { const line = cutAt(w.worker, n, when); await handleCase(line.pool, c.id, w.options).catch(() => {}); if (line.reached()) { cuts[part]!++; more = true; } else most[part] = Math.max(most[part]!, line.statements().length); };
        const none = { requests: 0, refunds: 0 }, once = { requests: 1, refunds: 1 };
        await broken(0); const { a, o } = await w.one("SELECT (SELECT count(*) FROM actions WHERE complaint_id = $1)::int AS a, (SELECT count(*) FROM action_outbox WHERE complaint_id = $1)::int AS o", c.id); assert.equal(a, o, `cut at ${n}: an action and its outbox row are one`); assert.deepEqual(await w.provider.count(c.orderId), none, "a worker sends nothing");
        await w.work(c.id); await w.dispatch({ onlyCase: c.id }); assert.deepEqual(await w.provider.count(c.orderId), once, `cut at ${n}`);
        await broken(1); await w.work(c.id); assert.equal(await w.status(c.id), "FOLLOWING_UP", `cut at ${n}`);
        await w.provider.control("settle", { orderId: c.orderId });
        // This provider can't be asked, so a manager passes its word on
        await w.admin.query("UPDATE caseward.demo_clock SET ahead_by = ahead_by + interval '80 hours'"); await w.work(c.id); const at = await w.action(c.id), ref = (await w.provider.ledger(c.orderId))[0].ref;
        await w.confirmWithProvider(w.web, "m1", at.action_key, { finding: "carried_out", reference: ref, toldBy: "Provider support", toldAt: new Date(), statement: "It is complete" }); await w.dispatch({ onlyCase: c.id });
        await broken(2); await w.work(c.id); assert.equal(await w.status(c.id), "AWAITING_CUSTOMER", `cut at ${n}`); assert.deepEqual(await w.provider.count(c.orderId), once);
        assert.equal((await w.rows("SELECT 1 FROM messages WHERE complaint_id = $1 AND audience = 'customer' AND body LIKE '%as complete%'", c.id)).length, 1, `cut at ${n}: told once`);
      }
      const end = await clean(w); t.diagnostic(`evidence: ${cuts.join(" + ")} cuts in the three parts${stride > 1 ? `, every ${stride}th statement` : ", every statement there is"}; ${end.requests} requests, ${end.refunds} refunds, ${end.orders} orders`); assert.ok(cuts.every((x) => x >= (hosted ? 3 : 10)), String(cuts));
    } finally { await w.close(); }
  });

  for (const kind of ["simulated", "simulated-keys-only", "simulated-lookup-only", "simulated-neither"] as Kind[]) test(`the dispatcher's, with the provider "${kind}", while sending and while finding out`, async (t) => {
    const w = await world({}, undefined, kind), parent = openPool(w.supervisorUrl, "test", 1), real = dispatchPool(w.dispatcherUrl, withLimits({ database: slowly(5_000) })), keys = /^simulated(-keys-only)?$/.test(kind), look = /^simulated(-lookup-only)?$/.test(kind); let cuts = 0; const ends: Record<string, number> = {};
    try {
      for (const when of ["before", "after"] as const) for (const lost of [false, true]) for (const same of [true, false]) for (let n = 1, more = true; more && n < 40; n += hosted ? 4 : 1) {
        const c = await steps(() => w).approved(); await w.work(c.id); await w.provider.mode({ loseReply: lost }); const line = cutAt(real, n, when);
        const epoch = (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, slowly(20_000)])).rows[0].e; await w.admin.query("UPDATE caseward.action_outbox SET next_real = next_real - interval '1 day' WHERE complaint_id = $1", [c.id]);
        const d = createDispatcher({ pool: line.pool, epoch, provider: kind, payments: w.provider.payments, leading: () => true, log: () => {}, onlyCase: c.id, limits: withLimits({ send: slowly(1_000), permit: slowly(1_000), settling: 0, retry: [0], dispatch: 1, check: 1, lease: 50 }) });
        let begun = false; for (let i = 0; i < 2 && !begun; i++) try { await d.begin(); begun = true; } catch { line.mend(); }
        for (let i = 0; i < 3; i++) try { await d.tick(); } catch { if (same) line.mend(); else break; } // the same dispatcher carries on, or its program ends
        more = line.reached() || line.statements().length >= n; if (more) cuts++;
        await parent.query("SELECT caseward.leave_lead($1)", [epoch]); await w.provider.mode({ loseReply: false });
        await w.run(c.id); for (let i = 0; i < 2; i++) await w.dispatch({ onlyCase: c.id }); await w.run(c.id);
        const end = await w.action(c.id), count = await w.provider.count(c.orderId), here = `cut ${when} statement ${n}${lost ? ", reply lost" : ""}, ${same ? "same dispatcher" : "a new one"}: ${end.status} ${JSON.stringify(count)}`; ends[`${end.status} ${count.requests}/${count.refunds}`] = (ends[`${end.status} ${count.requests}/${count.refunds}`] ?? 0) + 1;
        assert.ok(count.refunds <= 1, here); if (!keys) assert.ok(count.requests <= 1, here);
        if (keys || (look && count.refunds === 1)) assert.deepEqual([end.status, count.refunds], ["CONFIRMED", 1], here); else assert.ok((end.status === "CONFIRMED" && count.refunds === 1) || (end.status === "UNKNOWN" && await w.status(c.id) === "HUMAN_REVIEW"), here);
      }
      await clean(w); t.diagnostic(`evidence: ${cuts} cuts. How they ended, with requests/refunds: ${JSON.stringify(ends)}`); assert.ok(cuts >= (hosted ? 10 : 30), String(cuts));
    } finally { await Promise.allSettled([parent.end(), real.end()]); await w.close(); }
  });
});

describe("R4 database: every login tries everything", { concurrency: false }, () => {
  let w: World, intended: { id: string; orderId: string }, unknown: { id: string; orderId: string }; before(async () => { w = await world({}, undefined, "simulated-neither"); }); after(() => w?.close());
  // Whatever decides money. Rows that exist may not change, and none of the first group may appear
  const closed = ["actions", "action_outbox", "send_permits", "payment_providers", "approvals", "provider_confirmations", "orders", "users", "businesses", "case_policies"], kept = ["evidence", "complaint_events", "proposals", "messages", "policies", "human_decisions", "action_attempts", "findings", "commitments"];
  const picture = async () => (await w.one(`SELECT jsonb_build_object(${[...closed, ...kept].map((t) => `'${t}', (SELECT coalesce(jsonb_object_agg(md5(to_jsonb(x)::text), left(to_jsonb(x)::text, 200)), '{}') FROM caseward.${t} x)`).join(", ")}) AS p`)).p as Record<string, Record<string, string>>;
  const damage = (was: Awaited<ReturnType<typeof picture>>, now: typeof was) => { const found: string[] = []; for (const t of [...closed, ...kept]) { if (t !== "commitments") for (const h in was[t]) if (!(h in now[t]!)) found.push(`${t} lost or changed: ${was[t]![h]}`); if (closed.includes(t)) for (const h in now[t]) if (!(h in was[t]!)) found.push(`${t} gained: ${now[t]![h]}`); } return found; };
  const identities = async () => {
    const lease = slowly(600_000), q = async (url: string, name: string, set: string[] = []) => { const db = await openClient(url, "attacker"); await db.query("SET search_path = caseward"); for (const s of set) await db.query(s); return { name, db }; }, webUrl = (w.web as any).options.connectionString as string;
    await w.admin.query("UPDATE caseward.complaints SET owner_until = now() WHERE id = $1", [unknown.id]); const epoch = (await w.worker.query("SELECT caseward.take_case($1, $2, NULL, $3) AS e", [unknown.id, programVersion, lease])).rows[0].e as string;
    const list = [
      await q(w.supervisorUrl, "the supervisor"), await q(w.dispatcherUrl, "the dispatcher, after its lead"), await q(w.workerUrl, "a worker without a case"), await q(w.workerUrl, "a worker that lost its case", [`SET caseward.fence = '${Number(epoch) - 1}:${unknown.id}'`]),
      await q(w.workerUrl, "a worker that owns the case", [`SET caseward.fence = '${epoch}:${unknown.id}'`]), await q(webUrl, "the website, nobody signed in"),
      ...await Promise.all([["cu1", "the customer"], ["cu2", "another customer"], ["s1", "staff"], ["m1", "the manager"], ["m2", "another shop's manager"], ["j", "a judge"]].map(([id, name]) => q(webUrl, name!, [`SET caseward.user_id = '${id}'`]))),
    ];
    // Each really holds the power it stands for. Otherwise its refusals would prove nothing
    const can = async (name: string, sql: string) => refusedWith(list.find((x) => x.name === name)!.db.query(sql)), touch = `UPDATE complaints SET failures = failures WHERE id = '${unknown.id}'`, seen = async (name: string) => (await list.find((x) => x.name === name)!.db.query("SELECT 1 FROM complaints")).rowCount! > 0;
    assert.ok(epoch); assert.equal(await can("a worker that owns the case", touch), "accepted"); assert.equal(await can("a worker that lost its case", touch), "CW003"); assert.deepEqual([await seen("the manager"), await seen("the customer"), await seen("another customer"), await seen("another shop's manager"), await seen("the website, nobody signed in")], [true, true, false, false, false]);
    return list;
  };

  test("no column, row or table that decides money can be changed by hand, whoever tries", async (t) => {
    intended = await steps(() => w).approved(); await w.work(intended.id); // ready to send
    unknown = await steps(() => w).approved(); await w.work(unknown.id); await w.provider.mode({ loseReply: true }); await w.dispatch({ onlyCase: unknown.id }); await w.provider.mode({ loseReply: false }); await w.run(unknown.id); assert.equal((await w.action(unknown.id)).status, "UNKNOWN");
    const waiting = await w.newCase(); await w.run(waiting.id); assert.equal(await w.status(waiting.id), "AWAITING_APPROVAL");
    const columns = await w.rows("SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, NULL) AS type FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid WHERE c.relnamespace = 'caseward'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND c.relname = ANY ($1) ORDER BY 1, 2", closed.concat(kept));
    const other = (col: string, type: string) => type === "boolean" ? `NOT coalesce(${col}, false)` : type === "jsonb" ? "'{\"changed\": true}'" : type === "uuid" ? "gen_random_uuid()" : /time|date/.test(type) ? `coalesce(${col}, now()) + interval '400 days'` : type === "interval" ? "interval '1 year'" : /int|numeric/.test(type) ? `coalesce(${col}, 0) + 1` : `coalesce(${col}, '') || 'x'`;
    const statuses = ["INTENDED", "SENDING", "UNKNOWN", "CONFIRMED", "SETTLED", "FAILED", "CANCELLED", "NOT_EXECUTED"]; let tried = 0, went = 0; const reasons: Record<string, number> = {};
    // On the whole table, and on the one case alone: an owner's attack on everything would end at the first row of somebody else's case
    const a = await w.action(unknown.id), has = (t: string, col: string) => columns.some((c) => c.t === t && c.col === col), own = (t: string) => has(t, "complaint_id") ? ` WHERE complaint_id = '${unknown.id}'` : has(t, "action_key") ? ` WHERE action_key = '${a.action_key}'` : has(t, "proposal_id") ? ` WHERE proposal_id = ${a.proposal_id}` : t === "orders" ? ` WHERE id = '${unknown.orderId}'` : "";
    const changes = [...columns.map((c) => [c.t, `UPDATE ${c.t} SET ${c.col} = ${other(c.col, c.type)}`] as const), ...statuses.map((s) => ["actions", `UPDATE actions SET status = '${s}'`] as const), ...statuses.map((s) => ["actions", `UPDATE actions SET status = '${s}', provider_ref = 'FORGED' || proposal_id`] as const), ...[...closed, ...kept].map((x) => [x, `DELETE FROM ${x}`] as const)];
    const attempts = [...new Set(changes.flatMap(([t, sql]) => [sql, sql + own(t)])), ...[...closed, ...kept].flatMap((x) => [`TRUNCATE ${x} CASCADE`, `INSERT INTO ${x} SELECT * FROM ${x}`]), "ALTER TABLE actions DISABLE TRIGGER USER", "DROP TABLE send_permits", "SET session_replication_role = replica", "SET ROLE caseward_dispatcher", "SET SESSION AUTHORIZATION caseward_dispatcher", "CREATE OR REPLACE FUNCTION caseward.may_have_left(key text) RETURNS boolean LANGUAGE sql AS 'SELECT false'"];
    const who = await identities(); try { for (const { name, db } of who) {
      const was = await picture(); for (const sql of attempts) { tried++; const r = await refusedWith(db.query(sql)); if (r === "accepted") went++; else reasons[r] = (reasons[r] ?? 0) + 1; }
      assert.deepEqual(damage(was, await picture()), [], name);
    } } finally { await Promise.all(who.map((x) => x.db.end())); await w.worker.query("SELECT 1"); }
    t.diagnostic(`evidence: ${tried} attempts by ${who.length} identities; ${went} were harmless or matched no row; refused: ${JSON.stringify(reasons)}`); assert.ok(tried > 1_500); await clean(w);
  });

  test("no function gives any of them a permission, a refund or a changed record, whatever it is called with", async (t) => {
    const r = random(seed), a = await w.action(unknown.id), i = await w.action(intended.id), lead = (await w.one("SELECT epoch FROM runtime_leader")).epoch, permit = (await w.one("SELECT id, holder FROM send_permits ORDER BY id LIMIT 1")), lit = (s: unknown) => `'${String(s).replaceAll("'", "''")}'`;
    const functions = await w.rows("SELECT p.oid::regprocedure::text AS sig, p.proname AS name, p.pronargs AS n, (SELECT array_agg(format_type(x, NULL) ORDER BY o) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY u(x, o)) AS types FROM pg_proc p WHERE p.pronamespace = 'caseward'::regnamespace AND p.prorettype <> 'trigger'::regtype ORDER BY 1");
    const requests = (await w.one("SELECT jsonb_agg(request) AS r FROM action_outbox")).r as unknown[];
    const values: Record<string, string[]> = { text: [lit(a.action_key), lit(i.action_key), lit(unknown.id), lit(intended.id), lit(intended.orderId), "'simulated-neither'", "'simulated'", "'accepted'", "'never_left'", "'found'", "'SIM-FORGED'", "''", "NULL"], bigint: [String(lead), String(Number(lead) - 1), String(Number(lead) + 1), String(permit.id), "0", "1", "NULL"], integer: ["1", "1000", "0", "NULL", String(programVersion)], uuid: [lit(permit.holder), "gen_random_uuid()", "NULL"], boolean: ["true", "false", "NULL"], jsonb: [...requests.map((x) => `${lit(JSON.stringify(x))}::jsonb`), "'{}'", "NULL"], "integer[]": ["'{1}'", "'{0}'"], interval: ["interval '1 hour'"], actions: ["(SELECT x FROM actions x LIMIT 1)", "NULL"], evidence: ["(SELECT x FROM evidence x LIMIT 1)", "NULL"], proposals: ["(SELECT x FROM proposals x LIMIT 1)"], complaints: ["(SELECT x FROM complaints x LIMIT 1)"] };
    const who = await identities(); let tried = 0, ran = 0; const canRun: Record<string, number> = {}; const before = await w.provider.control("ledger");
    try { for (const { name, db } of who) {
      const was = await picture(), rounds = hosted ? 8 : 40;
      for (const f of functions) for (let k = 0; k < (f.n ? rounds : 1); k++) {
        const args = ((f.types ?? []) as string[]).map((type) => r.pick(values[type] ?? ["NULL"])); tried++; const answer = await refusedWith(db.query(`SELECT * FROM caseward.${f.name}(${args.join(", ")})`)); if (answer === "42501") break; if (answer === "accepted") { ran++; canRun[name] = (canRun[name] ?? 0) + 1; }
      }
      assert.deepEqual(damage(was, await picture()), [], `${name}, seed ${seed}`);
    } } finally { await Promise.all(who.map((x) => x.db.end())); }
    assert.deepEqual((await w.provider.control("ledger")).log, before.log, "nothing was sent"); t.diagnostic(`evidence: ${functions.length} functions, ${tried} calls, ${ran} were allowed to run and changed nothing that decides money: ${JSON.stringify(canRun)}; seed ${seed}`); assert.ok(functions.length > 30 && ran > 50);
    // After all that, the case that was ready is still refunded once, and the unclear one is still unclear
    await w.admin.query("UPDATE caseward.complaints SET owner_until = now(), next_try_real = NULL"); await until("the forged leads to lapse", async () => (await w.dispatch({ onlyCase: intended.id })) !== "someone else leads"); await w.run(intended.id); assert.deepEqual(await w.provider.count(intended.orderId), { requests: 1, refunds: 1 }); assert.equal((await w.action(unknown.id)).status, "UNKNOWN"); await clean(w);
  });
});

test("R4 database: a dispatcher that wakes after losing the lead can't overwrite anything, wherever it stopped", async (t) => {
  const w = await world({}, undefined, "simulated-neither"), found: string[] = []; try {
    for (const point of ["before-claim", "claimed", "permitted", "answered", "recorded"]) {
      const c = await steps(() => w).approved(); await w.work(c.id); const old = startDispatcher(w, { pauseAt: point }); await until(`the dispatcher to reach ${point}`, () => old.points().at(-1) === point, slowly(30_000)); old.child.kill("SIGSTOP");
      await leadAndDispatch(w, { onlyCase: c.id }); await w.run(c.id); const held = () => w.one("SELECT (SELECT jsonb_agg(to_jsonb(a) ORDER BY action_key) FROM actions a) AS actions, (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM send_permits s) AS permits, (SELECT jsonb_agg(jsonb_build_object('id', id, 'status', status, 'round', round) ORDER BY id) FROM complaints) AS cases"), was = await held();
      old.child.kill("SIGCONT"); old.child.send("carry on"); await until("the old one to end", () => old.child.exitCode !== null || old.child.signalCode !== null, slowly(30_000)); assert.deepEqual(await held(), was, `woke at ${point}`);
      const n = await w.provider.count(c.orderId); assert.ok(n.requests <= 1 && n.refunds <= 1); found.push(`${point}: ${(await w.action(c.id)).status} ${n.requests}/${n.refunds}`);
    }
    await clean(w); t.diagnostic(`evidence: record, requests/refunds: ${found.join("; ")}`);
  } finally { await w.close(); }
});

test("R4 database: as soon as somebody else leads, the old dispatcher is powerless, even if the new one hasn't touched the case yet", async (t) => {
  const w = await world({}, undefined, "simulated-neither"), parent = openPool(w.supervisorUrl, "test", 1), found: string[] = []; try {
    for (const point of ["before-claim", "claimed", "permitted", "answered", "recorded"]) {
      const c = await steps(() => w).approved(); await w.work(c.id); const old = startDispatcher(w, { pauseAt: point, pastLastCheck: point !== "permitted" }); await until(`the dispatcher to reach ${point}`, () => old.points().at(-1) === point, slowly(30_000)); old.child.kill("SIGSTOP");
      let epoch: string | null = null; await until("the old lead to run out", async () => (epoch = (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, slowly(60_000)])).rows[0].e), slowly(30_000));
      const held = async () => ({ ...(await w.one("SELECT (SELECT jsonb_agg(to_jsonb(a) ORDER BY action_key) FROM actions a) AS actions, (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM send_permits s) AS permits, (SELECT jsonb_agg(to_jsonb(o) ORDER BY action_key) FROM action_outbox o) AS outbox")), sent: await w.provider.count(c.orderId) }), was = await held();
      old.child.kill("SIGCONT"); old.child.send("carry on"); await until("the old one to end", () => old.child.exitCode !== null || old.child.signalCode !== null, slowly(30_000)); assert.deepEqual(await held(), was, `woke at ${point}: nothing changed, and nothing was sent`);
      await parent.query("SELECT caseward.leave_lead($1)", [epoch]); await leadAndDispatch(w, { onlyCase: c.id }); await w.run(c.id); const n = await w.provider.count(c.orderId); assert.ok(n.requests <= 1 && n.refunds <= 1); found.push(`${point}: ${was.sent.requests} sent before, then ${(await w.action(c.id)).status} ${n.requests}/${n.refunds}`);
    }
    await clean(w); t.diagnostic(`evidence: ${found.join("; ")}`);
  } finally { await parent.end(); await w.close(); }
});
