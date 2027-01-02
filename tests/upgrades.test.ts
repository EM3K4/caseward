// A database that already holds cases must reach the current version with every row intact, or stay exactly as it was.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { codeOf, openClient } from "../src/db/connect.ts";
import { prepareDatabase } from "../src/db/setup.ts";
import { fingerprint, loadUpgrades, upgradeFrom } from "../src/db/upgrades.ts";
import { cannotRunHosted, refusedWith, startWorker, steps, until, world, type World } from "./helpers.ts";
import { versionOne } from "./version-1.ts";

const real = loadUpgrades(), next = (sql: string) => [...real, upgradeFrom(real.length + 2, "made-up", sql)];

/** Every row of every table, except the upgrade history itself. */
const contents = async (w: World) => {
  const tables = (await w.rows("SELECT schemaname || '.' || tablename AS name FROM pg_tables WHERE schemaname IN ('caseward', 'omega') AND tablename <> 'schema_version' ORDER BY 1")).map((t) => t.name as string);
  const all: Record<string, unknown[]> = {};
  for (const t of tables) all[t] = (await w.rows(`SELECT to_jsonb(x)::text AS row FROM ${t} x ORDER BY 1`)).map((r) => r.row);
  return all;
};
/** Everything that makes up the structure and its protections, one line each. */
const structure = async (w: World) => (await w.rows(`
  WITH ours AS (SELECT oid, nspname FROM pg_namespace WHERE nspname IN ('caseward', 'omega')), rel AS (SELECT c.*, nspname FROM pg_class c JOIN ours ON ours.oid = relnamespace)
  SELECT concat_ws(' ', 'relation', nspname, relname, relkind, relrowsecurity, relacl) AS line FROM rel
  UNION ALL SELECT concat_ws(' ', 'column', nspname, relname, attname, format_type(atttypid, atttypmod), attnotnull, attacl, pg_get_expr(adbin, adrelid)) FROM rel JOIN pg_attribute a ON attrelid = rel.oid AND attnum > 0 AND NOT attisdropped LEFT JOIN pg_attrdef d ON adrelid = attrelid AND adnum = attnum
  UNION ALL SELECT concat_ws(' ', 'constraint', nspname, relname, conname, pg_get_constraintdef(k.oid)) FROM pg_constraint k JOIN rel ON rel.oid = conrelid
  UNION ALL SELECT concat_ws(' ', 'index', pg_get_indexdef(oid)) FROM rel WHERE relkind = 'i'
  UNION ALL SELECT concat_ws(' ', 'view', relname, pg_get_viewdef(oid)) FROM rel WHERE relkind = 'v'
  UNION ALL SELECT concat_ws(' ', 'trigger', nspname, relname, tgenabled, pg_get_triggerdef(t.oid)) FROM pg_trigger t JOIN rel ON rel.oid = tgrelid WHERE NOT tgisinternal
  UNION ALL SELECT concat_ws(' ', 'policy', nspname, relname, polname, polcmd, polroles::regrole[], pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)) FROM pg_policy JOIN rel ON rel.oid = polrelid
  UNION ALL SELECT concat_ws(' ', 'function', proacl, pg_get_functiondef(p.oid)) FROM pg_proc p JOIN ours ON ours.oid = pronamespace
  ORDER BY 1`)).map((r) => r.line as string);
const versions = async (w: World) => (await w.rows("SELECT version FROM schema_version ORDER BY 1")).map((r) => r.version);
const current = [1, ...real.map((u) => u.version)];
const withVersion1 = async (check: (w: World) => Promise<void>) => { const w = await world({}, []); try { assert.deepEqual(await versions(w), [1]); await check(w); } finally { await w.close(); } };

// What each upgrade is allowed to alter. Anything else that changes fails the test below.
const altered = [
  /^function .*caseward\.require_fence\(/, /^function .*caseward\.take_case\(cid text\)/, /^function .*caseward\.leave_case\(/, // 003: ownership now ends by itself
  // 004: only the dispatcher may say what became of an action
  /^function .*caseward\.(actor|check_action|check_human_decision|weigh_evidence)\(/, /^view attention /, /^constraint caseward actions actions_status_check /, /^column caseward actions (status|provider_ref) /, /^relation caseward action_attempts /,
];
const expected = (rows: Record<string, unknown[]>) => {
  const after = Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.map((x) => JSON.parse(x as string))]));
  // 003 adds three empty columns and two tables, and every upgrade raises each case's ownership number so that older workers are shut out.
  after["caseward.complaints"] = after["caseward.complaints"]!.map((c) => ({ ...c, owner_epoch: c.owner_epoch + 1, owner_until: null, owner_locked: false, owner_run: null }));
  // 004: a request that may have left is UNKNOWN until someone finds out. Its own tables are checked in the test itself.
  after["caseward.actions"] = after["caseward.actions"]!.map((a) => ({ ...a, status: a.status === "SENDING" ? "UNKNOWN" : a.status }));
  return { ...after, "caseward.runtime_leader": [{ epoch: 0, holder: null, only_row: true, until_real: "-infinity" }], "caseward.worker_runs": [] };
};
const parsed = (rows: Record<string, unknown[]>) => Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.map((x) => JSON.parse(x as string))]));
const sorted = (rows: Record<string, unknown[]>) => Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.map((x) => JSON.stringify(Object.entries(x as object).sort())).sort()]));

test("a real version 1 database with cases at every stage: every row survives, and unfinished cases finish with one refund", { skip: cannotRunHosted }, async () => {
  const w = await versionOne();
  try {
    const { isAt, finish, exactlyOne } = steps(() => w), c = w.saved.cases;
    assert.deepEqual(await Promise.all(Object.values(c).map((x) => w.status(x.id))), Object.values(c).map((x) => x.status));
    assert.deepEqual([(await w.provider.ledger(c.unsent.orderId)).length, (await w.provider.ledger(c.sent.orderId)).length], [0, 1]);
    const rows = await contents(w), rules = await structure(w);
    for (const t of ["caseward.actions", "caseward.approvals", "caseward.evidence", "caseward.messages", "omega.omega_workflow_runs", "omega.omega_workflow_runs_checkpoints"]) assert.ok(rows[t]!.length > 0, `${t} must hold something, or this proves nothing`);
    // An older worker is in the middle of a case when the upgrade arrives
    const old = await openClient(w.workerUrl, "test"); const { epoch } = (await old.query("SELECT caseward.take_case($1) AS epoch", [c.open.id])).rows[0];
    await old.query("SELECT set_config('caseward.fence', $1, false), set_config('search_path', 'caseward', false)", [`${epoch}:${c.open.id}`]);
    const add = "UPDATE complaints SET failures = failures + 1 WHERE id = $1";
    await old.query("BEGIN"); assert.equal(await refusedWith(old.query(add, [c.open.id])), "accepted"); await old.query("ROLLBACK");
    rows["caseward.complaints"] = (await contents(w))["caseward.complaints"]!;

    await prepareDatabase(w.adminUrl);
    assert.deepEqual(await versions(w), current); const { "caseward.action_outbox": outbox, "caseward.send_permits": permits, "caseward.payment_providers": providers, "caseward.provider_confirmations": confirmations, ...kept } = parsed(await contents(w));
    assert.deepEqual(sorted(kept), sorted(expected(rows))); assert.deepEqual([providers!.length, confirmations!.length], [4, 0]);
    // Every action that may have left CASEWARD has a permission on record, so its order is never taken for untouched
    const before = parsed(rows)["caseward.actions"]!, left = before.filter((a) => !["INTENDED", "CANCELLED"].includes(a.status)); assert.ok(before.some((a) => a.status === "SENDING") && left.some((a) => a.status === "SETTLED"));
    assert.deepEqual(outbox!.map((o) => o.action_key).sort(), before.map((a) => a.action_key).sort()); assert.ok(outbox!.every((o) => o.request.key && o.request.amount === 1499 && o.policy_sha256));
    assert.deepEqual(permits!.map((p) => [p.action_key, p.outcome]).sort(), left.map((a) => [a.action_key, a.status === "SENDING" ? "unclear" : "accepted"]).sort());
    const after = new Set(await structure(w)), gone = rules.filter((line) => !after.has(line));
    assert.deepEqual(gone.filter((line) => !altered.some((a) => a.test(line))), []); for (const a of altered) assert.ok(gone.some((line) => a.test(line)), `${a} was expected to change`);

    assert.equal(await refusedWith(old.query(add, [c.open.id])), "CW003", "it can't write to the case it held");
    assert.equal(await refusedWith(old.query("SELECT caseward.take_case($1)", [c.agreed.id])), "42883", "or take another");
    await old.end();

    for (const x of [c.agreed, c.unsent, c.sent]) { await finish(x); await exactlyOne(x); }
    for (const x of [c.open, c.investigating]) { const worker = startWorker(w, x.id); await until("a proposal", isAt(x.id, "AWAITING_APPROVAL")); await worker.stop(); }
    for (const x of [c.waiting, c.open, c.investigating]) { await w.approve(x.id); await finish(x); await exactlyOne(x); }
    assert.deepEqual([await w.status(c.person.id), await w.status(c.finished.id)], ["HUMAN_REVIEW", "RESOLVED"]);
    assert.equal(await w.viewCase(w.web, "cu2", c.waiting.id), undefined); assert.ok(await w.viewCase(w.web, "cu1", c.waiting.id));
  } finally { await w.close(); }
});

test("a new database and an upgraded one have the same structure and rules", async () => {
  const fresh = await world(); const a = await structure(fresh); assert.deepEqual(await versions(fresh), current); await fresh.close();
  await withVersion1(async (w) => { await prepareDatabase(w.adminUrl); assert.deepEqual(await structure(w), a); });
});

describe("an upgrade that can't finish changes nothing", () => {
  const damage = "ALTER TABLE complaints ADD COLUMN extra int; DELETE FROM demo_clock; ";
  const unchanged = async (w: World, attempt: () => Promise<unknown>) => {
    const c = await w.newCase(); const rows = await contents(w), rules = await structure(w);
    const error = await attempt().then(() => assert.fail("it must not succeed"), (e) => e);
    assert.deepEqual(await versions(w), [1]); assert.deepEqual(await contents(w), rows); assert.deepEqual(await structure(w), rules);
    await prepareDatabase(w.adminUrl); assert.deepEqual(await versions(w), current); await w.run(c.id); assert.equal(await w.status(c.id), "AWAITING_APPROVAL");
    return error;
  };
  test("an error in the last of several upgrades", async () => withVersion1(async (w) => {
    const error = await unchanged(w, () => prepareDatabase(w.adminUrl, next(damage + "SELECT 1 / 0")));
    assert.match(error.message, /made-up.*nothing was changed/); assert.equal(codeOf(error), "22012");
  }));
  test("the connection is cut halfway", async () => withVersion1(async (w) => {
    await unchanged(w, async () => {
      const attempt = prepareDatabase(w.adminUrl, next(damage + "SELECT pg_sleep(60)")); attempt.catch(() => {});
      await until("the upgrade is halfway", async () => (await w.rows("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND wait_event = 'PgSleep'")).length > 0);
      return attempt;
    });
  }));
  test("a stuck worker holds a table: it gives up instead of waiting for ever", async () => withVersion1(async (w) => {
    const stuck = await w.worker.connect(); let started = 0, waited = 0;
    const error = await unchanged(w, async () => {
      await stuck.query("BEGIN"); await stuck.query("SELECT 1 FROM caseward.complaints LIMIT 1"); started = Date.now();
      const letGo = setTimeout(() => void stuck.query("ROLLBACK"), 30_000); // so a missing limit fails this test instead of hanging it
      try { return await prepareDatabase(w.adminUrl, next(damage)); } finally { waited = Date.now() - started; clearTimeout(letGo); await stuck.query("ROLLBACK"); stuck.release(); }
    });
    assert.equal(codeOf(error), "55P03"); assert.ok(waited >= 9_000 && waited < 30_000, `gave up after ${waited} ms`);
  }));
});

test("three programs starting at once apply each upgrade once", async () => withVersion1(async (w) => {
  const slow = next("SELECT pg_sleep(3)"); // so the others arrive while the first is still busy
  await Promise.all([1, 2, 3].map(() => prepareDatabase(w.adminUrl, slow))); assert.deepEqual(await versions(w), [...current, slow.length + 1]);
}));
test("an older program refuses a newer database, and an altered upgrade is refused", async () => {
  const w = await world();
  try {
    const rows = await contents(w);
    await assert.rejects(prepareDatabase(w.adminUrl, []), /knows only up to 1/);
    await assert.rejects(prepareDatabase(w.adminUrl, [upgradeFrom(2, real[0]!.name, real[0]!.sql + "\n-- edited later"), ...real.slice(1)]), /not the one this database received/);
    assert.deepEqual(await versions(w), current); assert.deepEqual(await contents(w), rows);
  } finally { await w.close(); }
});

test("released files are never edited, and a missing number is noticed", () => {
  const fixed = { "schema.sql": "0b2b3b99a9eeb1112dd60ada2a6259683d24af011f39fe1f2b8d00631b095235", "upgrades/002-upgrade-history.sql": "fe61a6c9c361d52837cc71158053df86f8cf690cc0ab2a520dcb9430d3780f81",
    "upgrades/003-supervision.sql": "e8377efce84ea0588366e47f716059e7121c979f02f3d6326c0692c491be4250", "upgrades/004-dispatch.sql": "947b6c52ff6584b1e6ab963e2460e75cb777042f58d8687d4b1e3d2c1882bb90" };
  assert.equal(Object.keys(fixed).length, real.length + 1, "every released file must be listed here");
  for (const [file, expected] of Object.entries(fixed)) assert.equal(fingerprint(readFileSync(new URL(`../src/db/${file}`, import.meta.url), "utf8")), expected, `${file} was edited: add a new upgrade instead`);
  assert.equal(fingerprint("a\r\nb"), fingerprint("a\nb"));
  const folder = mkdtempSync(join(tmpdir(), "caseward-upgrades-"));
  try { for (const n of ["002", "004"]) writeFileSync(join(folder, `${n}-x.sql`), "SELECT 1"); assert.throws(() => loadUpgrades(pathToFileURL(folder + "/")), /none missing/); } finally { rmSync(folder, { recursive: true }); }
});
