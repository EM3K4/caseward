// Creates Omega's tables once, then exits. Separate process so the always-running supervisor never loads Omega (about 200 MB).
import { pool } from "./connect.mjs"; import { PostgresWorkflowRunStore } from "@future-agi/omega-core";
const db = pool(process.env.DATABASE_URL, "caseward-setup"); await new PostgresWorkflowRunStore({ client: db, connect: () => db.connect(), schema: "m0_omega" }).listByThread("setup", { limit: 1 }); await db.end(); process.exit(0);
