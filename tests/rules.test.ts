// Rules the database keeps by itself, checked by trying to break each one with the real web, worker and owner logins.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { codeOf } from "../src/db/connect.ts";
import { programVersion } from "../src/db/upgrades.ts";
import { prepareDatabase } from "../src/db/setup.ts";
import { cannotRunHosted, world, type World } from "./helpers.ts";

let w: World, ready: Record<string, { id: string; orderId: string }>;
before(async () => {
  w = await world();
  const make = async (to: string, scans?: unknown, customer = "cu1", business = "b1") => {
    const c = await w.newCase(scans, customer, business);
    if (to === "OPEN") return c;
    await w.run(c.id); if (to === "AWAITING_APPROVAL" || to === "HUMAN_REVIEW") return c;
    await w.approve(c.id, business === "b1" ? "m1" : "m2"); await w.run(c.id); if (to === "FOLLOWING_UP") return c;
    await w.provider.control("settle", { orderId: c.orderId }); await w.run(c.id); return c;
  };
  ready = {
    open: await make("OPEN"), waiting: await make("AWAITING_APPROVAL"), sent: await make("FOLLOWING_UP"), done: await make("AWAITING_CUSTOMER"),
    person: await make("HUMAN_REVIEW", { status: "DELIVERED", otpVerified: true, address: "Flat 4B, Rose Court, 560034" }), other: await make("AWAITING_APPROVAL", undefined, "cu2", "b2"),
  };
  await w.businessNote(w.web, "s1", ready.waiting!.id, "Private: driver under review", "business_only");
});
after(() => w?.close());

const id = (name: string) => ready[name]!.id;
type Who = "owner" | "worker" | `web:${string}`;
/** Tries something and always undoes it. Returns the refusal code, or "accepted". */
async function attempt(who: Who, sql: string, values: unknown[] = [], holding?: string, epoch?: string): Promise<string> {
  const pool: pg.Pool = who === "owner" ? w.admin : who === "worker" ? w.worker : w.web, client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config('search_path', 'caseward', true)");
    if (who.startsWith("web:")) await client.query("SELECT set_config('caseward.user_id', $1, true)", [who.slice(4)]);
    // Become the case's owner the way a real worker does. The rollback below undoes it.
    if (holding) await client.query("SELECT set_config('caseward.fence', $1, true)", [`${epoch ?? (await client.query("SELECT take_case($1, $2, NULL, 60000) AS epoch", [holding, programVersion])).rows[0].epoch}:${holding}`]);
    else if (who === "worker") await client.query("SELECT set_config('caseward.fence', '', true)");
    await client.query(sql, values); await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    return "accepted";
  } catch (error) { return codeOf(error) ?? String(error); } finally { await client.query("ROLLBACK"); await client.query("SELECT pg_advisory_unlock_all()"); client.release(); }
}
const NO_PERMISSION = "42501", DUPLICATE = "23505", BROKEN_RULE = "23514";
const refuses = (name: string, code: string, who: Who, sql: string, values: () => unknown[] = () => [], holding?: () => string) => test(`${code === "accepted" ? "allows" : "refuses"}: ${name}`, async () => assert.equal(await attempt(who, sql, values(), holding?.()), code));
const allows = (name: string, who: Who, sql: string, values: () => unknown[] = () => [], holding?: () => string) => refuses(name, "accepted", who, sql, values, holding);
const move = "UPDATE complaints SET status = $2 WHERE id = $1";

describe("stages", () => {
  for (const to of ["RESOLVED", "AWAITING_APPROVAL", "ACTION_IN_PROGRESS", "FOLLOWING_UP", "UNCONFIRMED", "DECLINED"]) refuses(`OPEN straight to ${to}`, "CW004", "owner", move, () => [id("open"), to]);
  allows("OPEN to INVESTIGATING", "owner", move, () => [id("open"), "INVESTIGATING"]);
  refuses("starting an action with no approval", "CW002", "owner", move, () => [id("other"), "ACTION_IN_PROGRESS"]);
  refuses("starting an action after new evidence", "CW001", "owner", move, () => [id("waiting"), "ACTION_IN_PROGRESS"]);
  refuses("asking the customer to confirm before the outcome is verified", "CW004", "owner", move, () => [id("sent"), "AWAITING_CUSTOMER"]);
  refuses("RESOLVED while the customer is silent", "CW004", "owner", move, () => [id("done"), "RESOLVED"]);
  allows("UNCONFIRMED while the customer is silent", "owner", move, () => [id("done"), "UNCONFIRMED"]);
  refuses("reopening without the customer", "CW004", "owner", move, () => [id("done"), "REOPENED"]);
  refuses("declining without a person's decision", "CW004", "owner", move, () => [id("person"), "DECLINED"]);
  refuses("investigating again while an action is unsettled", "CW004", "owner", move, () => [id("sent"), "INVESTIGATING"]);
  refuses("changing the round by hand", "CW004", "owner", "UPDATE complaints SET round = 2, status = 'INVESTIGATING' WHERE id = $1", () => [id("open")]);
  refuses("rewriting the customer's words", "CW004", "owner", "UPDATE complaints SET customer_words = 'all fine' WHERE id = $1", () => [id("open")]);
  refuses("a second open complaint on one order", DUPLICATE, "web:cu1", "INSERT INTO complaints (id, order_id, customer_id, customer_words) VALUES ('X', $1, 'cu1', 'again')", () => [ready.open!.orderId]);
  refuses("a complaint about someone else's order", "CW002", "web:cu2", "INSERT INTO complaints (id, order_id, customer_id, customer_words) VALUES ('X', $1, 'cu2', 'mine')", () => [ready.open!.orderId]);
});

describe("records that can't be edited or deleted", () => {
  for (const table of ["evidence", "approvals", "policies", "case_policies", "complaint_events", "messages", "message_claims", "proposals", "findings", "action_attempts"])
    refuses(`deleting from ${table}, even as the owner`, "CW004", "owner", `DELETE FROM ${table}`);
  refuses("editing evidence", "CW004", "owner", "UPDATE evidence SET payload = '{}'");
  refuses("editing an approval", "CW004", "owner", "UPDATE approvals SET decision = 'approved'");
});

describe("what the provider said", () => {
  const report = (source: string, kind = "simulated") => `INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES ($1, '${source}', '${kind}', '{"status": "settled"}')`;
  for (const source of ["action_provider", "courier_trace", "provider_confirmation"]) for (const who of ["worker", "owner"] as const) refuses(`a ${source} report that didn't come from the provider, from the ${who}`, "CW002", who, report(source, source === "provider_confirmation" ? "business" : "simulated"), () => [id("sent")], who === "worker" ? () => id("sent") : undefined);
  refuses("a worker speaking for a customer", "CW002", "worker", report("customer_reply", "customer"), () => [id("sent")], () => id("sent"));
  for (const table of ["send_permits", "provider_confirmations"]) refuses(`the worker adding to ${table}`, NO_PERMISSION, "worker", `INSERT INTO ${table} (action_key) VALUES ('x')`, () => [], () => id("sent"));
  refuses("rewriting what was handed to the dispatcher", "CW004", "owner", "UPDATE action_outbox SET request = '{}'");
  refuses("changing what a provider guarantees", "CW004", "owner", "UPDATE payment_providers SET protected_for = '99 days'");
});

describe("actions", () => {
  const latest = "(SELECT max(id) FROM proposals WHERE complaint_id = $1)";
  refuses("an action with no approval", "CW002", "owner", `INSERT INTO actions (complaint_id, proposal_id) VALUES ($1, ${latest})`, () => [id("other")]);
  refuses("a second refund on one order", DUPLICATE, "owner", `INSERT INTO actions (complaint_id, proposal_id) VALUES ($1, ${latest})`, () => [id("sent")]);
  refuses("a replacement on top of a refund", DUPLICATE, "owner", `WITH p AS (INSERT INTO proposals (complaint_id, round, evidence_version, pass, kind, reasoning) SELECT id, round, evidence_version, 999999, 'replacement', 'x' FROM complaints WHERE id = $1 RETURNING id)
    INSERT INTO actions (action_key, provider_key, order_id, round, kind, complaint_id, proposal_id) SELECT 'k', 'k', order_id, round, 'replacement', complaint_id, proposal_id FROM actions WHERE complaint_id = $1`, () => [id("sent")]);
  refuses("changing the amount of an action", "CW004", "owner", "UPDATE actions SET amount = 9999 WHERE complaint_id = $1", () => [id("sent")]);
  refuses("taking a finished action back to SENDING", "CW004", "owner", "UPDATE actions SET status = 'SENDING' WHERE complaint_id = $1", () => [id("done")]);
  refuses("a refund larger than the order", "CW004", "owner", "INSERT INTO proposals (complaint_id, round, evidence_version, pass, kind, amount, reasoning) SELECT id, round, evidence_version, 999999, 'refund', 5000, 'x' FROM complaints WHERE id = $1", () => [id("waiting")]);
  refuses("a proposal worked out from old evidence", "CW001", "owner", "INSERT INTO proposals (complaint_id, round, evidence_version, pass, kind, amount, reasoning) SELECT id, round, evidence_version - 1, 999999, 'refund', 10, 'x' FROM complaints WHERE id = $1", () => [id("waiting")]);
  refuses("a promise marked kept with no evidence", BROKEN_RULE, "owner", "UPDATE commitments SET status = 'KEPT' WHERE complaint_id = $1", () => [id("sent")]);
});

describe("what a message may claim", () => {
  // Uses a message already saved on the case
  const on = (stage: string, column: string, value: string) => `INSERT INTO message_claims (message_id, claim, stage, ${column}) SELECT max(id), 'x', '${stage}', ${value} FROM messages WHERE complaint_id = $1`;
  refuses("'completed' while only accepted", "CW004", "owner", on("verified", "action_key", "(SELECT action_key FROM actions WHERE complaint_id = $1)"), () => [id("sent")]);
  refuses("'done' citing another case's action", "CW004", "owner", on("executed", "action_key", "(SELECT action_key FROM actions WHERE complaint_id = $2)"), () => [id("waiting"), id("sent")]);
  refuses("a fact citing another customer's evidence", "CW004", "owner", on("fact", "evidence_id", "(SELECT max(id) FROM evidence WHERE complaint_id = $2)"), () => [id("waiting"), id("other")]);
  refuses("'approved' with no approval", "CW004", "owner", on("approved", "evidence_id", "NULL"), () => [id("waiting")]);
  refuses("an established finding with no evidence", "CW004", "owner", "INSERT INTO findings (complaint_id, kind, statement) VALUES ($1, 'established', 'x')", () => [id("open")]);
});

describe("the web server's login", () => {
  refuses("changing a status", NO_PERMISSION, "web:m1", move, () => [id("waiting"), "ACTION_IN_PROGRESS"]);
  refuses("creating an action", NO_PERMISSION, "web:m1", "INSERT INTO actions (complaint_id, proposal_id) VALUES ($1, 1)", () => [id("waiting")]);
  refuses("writing a message", NO_PERMISSION, "web:m1", "INSERT INTO messages (complaint_id, author, audience, body, dedupe_key) VALUES ($1, 'agent', 'customer', 'refunded', 'x')", () => [id("waiting")]);
  refuses("reading Omega's tables", NO_PERMISSION, "web:j", "SELECT * FROM omega.omega_workflow_runs");
  const evidence = "INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES ($1, $2, $3, '{}')";
  refuses("a business faking courier evidence", NO_PERMISSION, "web:s1", evidence, () => [id("waiting"), "courier_scans", "simulated"]);
  refuses("a customer posing as the business", NO_PERMISSION, "web:cu1", evidence, () => [id("waiting"), "business_note", "business"]);
  refuses("a customer adding to someone else's case", NO_PERMISSION, "web:cu2", evidence, () => [id("waiting"), "customer_reply", "customer"]);
  refuses("another business adding to the case", NO_PERMISSION, "web:m2", evidence, () => [id("waiting"), "business_note", "business"]);
  allows("a customer adding to their own case", "web:cu1", evidence, () => [id("waiting"), "customer_reply", "customer"]);
  refuses("a manager moving the demo clock", "CW002", "web:m1", "UPDATE demo_clock SET ahead_by = ahead_by + '1 day'");
  refuses("moving the demo clock back", "CW004", "web:j", "UPDATE demo_clock SET ahead_by = ahead_by - '1 second'::interval");
  refuses("a customer answering before an outcome exists", "CW002", "web:cu1", "INSERT INTO confirmations (complaint_id, customer_id, answer) VALUES ($1, 'cu1', 'fixed')", () => [id("waiting")]);
  refuses("another customer answering", "CW002", "web:cu2", "INSERT INTO confirmations (complaint_id, customer_id, answer) VALUES ($1, 'cu2', 'fixed')", () => [id("done")]);
});

describe("the worker's login", () => {
  refuses("approving", NO_PERMISSION, "worker", "INSERT INTO approvals (proposal_id, decision, reason, decided_by) SELECT max(id), 'approved', 'x', 'm1' FROM proposals WHERE complaint_id = $1", () => [id("waiting")], () => id("waiting"));
  refuses("making itself a manager", NO_PERMISSION, "worker", "UPDATE users SET business_role = 'manager'");
  refuses("changing the policy", NO_PERMISSION, "worker", "INSERT INTO policies (business_id, contents, published_by) VALUES ('b1', '{}', 'm1')");
  refuses("resetting the evidence count", NO_PERMISSION, "worker", "UPDATE complaints SET evidence_version = 0", () => [], () => id("waiting"));
  refuses("writing without holding a case", "CW003", "worker", "INSERT INTO complaint_events (complaint_id, actor, what) VALUES ($1, 'worker', 'x')", () => [id("waiting")]);
  refuses("writing to a case it doesn't hold", "CW003", "worker", "INSERT INTO complaint_events (complaint_id, actor, what) VALUES ($1, 'worker', 'x')", () => [id("waiting")], () => id("open"));
  allows("writing to the case it holds", "worker", "INSERT INTO complaint_events (complaint_id, actor, what) VALUES ($1, 'worker', 'x')", () => [id("waiting")], () => id("waiting"));
  test("refuses: writing with an outdated ownership number", async () => assert.equal(await attempt("worker", "INSERT INTO complaint_events (complaint_id, actor, what) VALUES ($1, 'worker', 'x')", [id("waiting")], id("waiting"), "0"), "CW003"));
});

describe("who sees what", () => {
  const see = (who: string, sql: string, ...v: unknown[]) => w.as(w.web, who, async (db) => (await db.query(sql, v)).rows);
  test("customers see only their own cases", async () => { assert.deepEqual((await see("cu2", "SELECT id FROM complaints")).map((r) => r.id), [id("other")]); });
  test("a business sees only its own cases", async () => { assert.deepEqual((await see("m2", "SELECT id FROM complaints")).map((r) => r.id), [id("other")]); });
  test("nobody signed in sees nothing", async () => { for (const t of ["complaints", "evidence", "messages", "orders", "users", "approvals"]) assert.equal((await see("", `SELECT 1 FROM ${t}`)).length, 0, t); });
  test("a deactivated user sees no case records", async () => { await w.admin.query("UPDATE caseward.users SET active = false WHERE id = 's1'"); assert.equal((await see("s1", "SELECT 1 FROM complaints")).length, 0); await w.admin.query("UPDATE caseward.users SET active = true WHERE id = 's1'"); });
  test("private notes, reasoning, policy and staff messages are hidden from the customer, and shown to the business", async () => {
    const c = (await w.viewCase(w.web, "cu1", id("waiting")))!, b = (await w.viewCase(w.web, "s1", id("waiting")))!;
    assert.ok(!JSON.stringify(c).includes("driver under review")); assert.ok(JSON.stringify(b).includes("driver under review"));
    assert.equal(c.proposals.length, 0); assert.equal(c.policy, undefined); assert.equal(c.history.length, 0); assert.ok(c.messages.every((m: any) => m.audience === "customer"));
    assert.ok(b.proposals.length > 0 && b.policy && b.history.length > 0);
  });
  test("another customer and another business get nothing for this case", async () => { for (const who of ["cu2", "m2"]) assert.equal(await w.viewCase(w.web, who, id("waiting")), undefined); });
});

test("every status change is in the audit trail, in order, with who the case waited on", async () => {
  const steps = (await w.rows("SELECT detail FROM complaint_events WHERE complaint_id = $1 AND what = 'status' ORDER BY id", id("done"))).map((e) => `${e.detail.to}/${e.detail.waiting_on}`);
  assert.deepEqual(steps, ["INVESTIGATING/caseward", "AWAITING_APPROVAL/business", "ACTION_IN_PROGRESS/caseward", "FOLLOWING_UP/provider", "AWAITING_CUSTOMER/customer"]);
});
test("no password or key appears in the record or in Omega's checkpoints", async () => {
  const secrets = [w.provider.token, ...[w.workerUrl, w.dispatcherUrl, w.supervisorUrl, w.adminUrl].map((u) => decodeURIComponent(new URL(u).password))].filter((p) => p.length > 8);
  const all = JSON.stringify([await w.rows("SELECT * FROM complaint_events"), await w.rows("SELECT * FROM omega.omega_workflow_runs"), await w.rows("SELECT * FROM omega.omega_workflow_runs_checkpoints")]);
  assert.ok(secrets.length > 0); for (const s of secrets) assert.ok(!all.includes(s));
});
test("setting up again changes nothing: same logins, same record", { skip: cannotRunHosted }, async () => {
  const state = async () => [await w.rows("SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('caseward_web', 'caseward_worker', 'caseward_supervisor', 'caseward_dispatcher') ORDER BY 1"), await w.rows("SELECT count(*) FROM complaints")];
  const before = await state(); await prepareDatabase(w.adminUrl); assert.deepEqual(await state(), before);
});
