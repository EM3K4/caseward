// Creates Omega's main table, then exits. Its own process, so whoever prepares the database doesn't keep Omega (over 100 MB) in memory.
import { PostgresWorkflowRunStore } from "@future-agi/omega-core";
import { openPool } from "./connect.ts";

const pool = openPool(process.env.DATABASE_URL!, "caseward-setup", 1);
await new PostgresWorkflowRunStore({ client: pool, connect: () => pool.connect(), schema: "omega" }).listByThread("setup", { limit: 1 });
await pool.end();
process.exit(0);
