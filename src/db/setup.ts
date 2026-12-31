// Prepares a database for CASEWARD: limited logins, the shared record, and Omega's own tables. Safe to run at every start.
// Must finish before any worker starts. Only this step uses the database owner's login.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inTransaction, loginFor, openClient, type Role } from "./connect.ts";

const SCHEMA_VERSION = 1;

const createOmegaTable = (adminUrl: string) =>
  promisify(execFile)(process.execPath, ["--no-warnings", fileURLToPath(new URL("omega-tables.ts", import.meta.url))], { env: { PATH: process.env.PATH, DATABASE_CA: process.env.DATABASE_CA, DATABASE_URL: adminUrl } })
    .catch(() => { throw new Error("Omega's tables could not be created"); }); // the original error could contain the login

export async function prepareDatabase(adminUrl: string) {
  const admin = await openClient(adminUrl, "caseward-setup");
  try {
    // A password is set only when the login doesn't work yet. Setting it again, even to the same value, makes a connection pooler
    // such as Supabase's refuse the login until its saved copy expires.
    for (const role of ["caseward_web", "caseward_worker"] as Role[]) {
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

    await inTransaction(admin, async () => {
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('caseward:setup', 0))");
      const present = (await admin.query("SELECT to_regclass('caseward.schema_version') IS NOT NULL AS yes")).rows[0].yes;
      if (!present) await admin.query(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));
      const { version } = (await admin.query("SELECT max(version) AS version FROM caseward.schema_version")).rows[0];
      if (version !== SCHEMA_VERSION) throw new Error(`the database is at schema version ${version}, this program needs ${SCHEMA_VERSION}`);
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
  return { web: loginFor(adminUrl, "caseward_web").url, worker: loginFor(adminUrl, "caseward_worker").url };
}
