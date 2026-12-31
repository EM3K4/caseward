// Prepares a database for CASEWARD: limited logins, the shared record, and Omega's own tables. Safe to run at every start.
// Must finish before any worker starts. Only this step uses the database owner's login.
import { readFileSync } from "node:fs";
import { PostgresWorkflowRunStore } from "@future-agi/omega-core";
import { inTransaction, loginFor, openClient, openPool, type Role } from "./connect.ts";

const SCHEMA_VERSION = 1;

export async function prepareDatabase(adminUrl: string) {
  const admin = await openClient(adminUrl, "caseward-setup");
  try {
    for (const role of ["caseward_web", "caseward_worker"] as Role[]) {
      const { password } = loginFor(adminUrl, role); // hex, so safe to place in the statement
      for (let attempt = 1; ; attempt++) {
        try {
          const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount;
          await admin.query(`${exists ? "ALTER" : "CREATE"} ROLE ${role} LOGIN PASSWORD '${password}'`);
          break;
        } catch (error) {
          if (attempt === 5) throw error; // two setups at once can collide here
          await new Promise((r) => setTimeout(r, 100 * attempt));
        }
      }
    }

    await inTransaction(admin, async () => {
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('caseward:setup', 0))");
      const present = (await admin.query("SELECT to_regclass('caseward.schema_version') IS NOT NULL AS yes")).rows[0].yes;
      if (!present) await admin.query(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));
      const { version } = (await admin.query("SELECT max(version) AS version FROM caseward.schema_version")).rows[0];
      if (version !== SCHEMA_VERSION) throw new Error(`the database is at schema version ${version}, this program needs ${SCHEMA_VERSION}`);
    });

    // Omega creates its own main table. Its checkpoint table is copied from version 1.17.2, because workers are not allowed to create tables.
    const pool = openPool(adminUrl, "caseward-setup", 1);
    await new PostgresWorkflowRunStore({ client: pool, connect: () => pool.connect(), schema: "omega" }).listByThread("setup", { limit: 1 });
    await pool.end();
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
  return { web: loginFor(adminUrl, "caseward_web").url, worker: loginFor(adminUrl, "caseward_worker").url };
}
