// Prepares a database for CASEWARD: limited logins, the shared record and its upgrades, and Omega's own tables. Safe to run at every start.
// Must finish before any worker starts. Only this step uses the database owner's login.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type pg from "pg";
import { inTransaction, loginFor, openClient, type Role } from "./connect.ts";
import { applyUpgrades, loadUpgrades } from "./upgrades.ts";

const createOmegaTable = (adminUrl: string) =>
  promisify(execFile)(process.execPath, ["--no-warnings", fileURLToPath(new URL("omega-tables.ts", import.meta.url))], { env: { PATH: process.env.PATH, DATABASE_CA: process.env.DATABASE_CA, DATABASE_URL: adminUrl } })
    .catch(() => { throw new Error("Omega's tables could not be created"); }); // the original error could contain the login

// A password is set only when the login doesn't work yet. Setting it again, even to the same value, makes a connection pooler
// such as Supabase's refuse the login until its saved copy expires.
async function ensureLogins(admin: pg.Client, adminUrl: string, roles: Role[]) {
  for (const role of roles) {
    const { url, password } = loginFor(adminUrl, role); // hex, so safe to place in the statement
    const works = () => openClient(url, "caseward-setup").then((c) => c.end().then(() => true), () => false);
    for (let attempt = 0; !(await works()); attempt++) {
      if (attempt === 40) throw new Error(`the ${role} login isn't being accepted`);
      if (attempt % 20 === 0) {
        const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount;
        await admin.query(`${exists ? "ALTER" : "CREATE"} ROLE ${role} LOGIN PASSWORD '${password}'`).catch((error) => { if (attempt > 0) throw error; }); // two setups at once can collide
      }
      await new Promise((r) => setTimeout(r, attempt < 5 ? 100 : 1_000));
    }
  }
}

/** Where the SIMULATED provider keeps its own books when it has no disk. CASEWARD's logins can't see it, and it can't see CASEWARD's record. */
export async function prepareSimulator(adminUrl: string) {
  const admin = await openClient(adminUrl, "caseward-setup");
  try {
    await ensureLogins(admin, adminUrl, ["caseward_simulator"]);
    await inTransaction(admin, async () => {
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('caseward:setup', 0))");
      await admin.query(`CREATE SCHEMA IF NOT EXISTS sim_provider; CREATE TABLE IF NOT EXISTS sim_provider.ledger (id bigserial PRIMARY KEY, line jsonb NOT NULL);
        GRANT USAGE ON SCHEMA sim_provider TO caseward_simulator; GRANT SELECT, INSERT ON sim_provider.ledger TO caseward_simulator; GRANT USAGE ON SEQUENCE sim_provider.ledger_id_seq TO caseward_simulator`);
    });
  } finally { await admin.end(); }
  return loginFor(adminUrl, "caseward_simulator").url;
}

export async function prepareDatabase(adminUrl: string, upgrades = loadUpgrades()) {
  const admin = await openClient(adminUrl, "caseward-setup");
  try {
    await ensureLogins(admin, adminUrl, ["caseward_web", "caseward_worker", "caseward_supervisor", "caseward_dispatcher"]);

    await inTransaction(admin, async () => {
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('caseward:setup', 0))");
      const present = (await admin.query("SELECT to_regclass('caseward.schema_version') IS NOT NULL AS yes")).rows[0].yes;
      if (!present) await admin.query(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));
      await applyUpgrades(admin, upgrades);
    });

    // Omega creates its own main table. Its checkpoint table is copied from version 1.17.2, because workers are not allowed to create tables.
    if (!(await admin.query("SELECT to_regclass('omega.omega_workflow_runs') IS NOT NULL AS yes")).rows[0].yes) await createOmegaTable(adminUrl);
    await inTransaction(admin, async () => {
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('caseward:setup', 0))");
      await admin.query("CREATE TABLE IF NOT EXISTS omega.omega_workflow_runs_checkpoints (run_id text NOT NULL, seq integer NOT NULL, checkpoint_id text NOT NULL, payload jsonb NOT NULL, PRIMARY KEY (run_id, seq))");
      for (const table of ["omega_workflow_runs", "omega_workflow_runs_checkpoints"])
        await admin.query(`CREATE OR REPLACE TRIGGER fence BEFORE INSERT OR UPDATE OR DELETE ON omega.${table} FOR EACH ROW EXECUTE FUNCTION caseward.fence_workflow()`);
      await admin.query("GRANT USAGE ON SCHEMA omega TO caseward_worker; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA omega TO caseward_worker; GRANT USAGE ON ALL SEQUENCES IN SCHEMA omega TO caseward_worker");
    });
  } finally {
    await admin.end();
  }
  return { web: loginFor(adminUrl, "caseward_web").url, worker: loginFor(adminUrl, "caseward_worker").url, supervisor: loginFor(adminUrl, "caseward_supervisor").url, dispatcher: loginFor(adminUrl, "caseward_dispatcher").url };
}
