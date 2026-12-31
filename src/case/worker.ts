// The worker process. Finds cases that need something, one at a time each, until told to stop. It holds no state of its own.
import { writeSync } from "node:fs";
import { openPool } from "../db/connect.ts";
import { providerClient } from "../providers/client.ts";
import { handleCase, type Options } from "./driver.ts";
import { onReached } from "./session.ts";

const { DATABASE_URL, PROVIDER_URL, WORKER_POLL_MS = "1000", WORKER_ONLY_CASE, WORKER_TEST_KILL_AT, WORKER_TEST_PAUSE_AT, WORKER_TEST_LOG } = process.env;
if (!DATABASE_URL || !PROVIDER_URL) { console.error("DATABASE_URL and PROVIDER_URL are needed"); process.exit(1); }

if (WORKER_TEST_LOG) onReached(async (point) => {
  writeSync(1, `@${point}\n`);
  if (point === WORKER_TEST_KILL_AT) process.kill(process.pid, "SIGKILL");
  if (point === WORKER_TEST_PAUSE_AT) await new Promise((r) => process.once("message", r));
});

const pool = openPool(DATABASE_URL, "caseward-worker", 6);
const poll = Number(WORKER_POLL_MS), options: Options = { provider: providerClient(PROVIDER_URL), pollMs: poll };
let stopping = false;
if (WORKER_TEST_LOG) writeSync(1, "@started\n");
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { stopping = true; });

while (!stopping) {
  try {
    const { rows } = await pool.query("SELECT id FROM caseward.attention WHERE $1::text IS NULL OR id = $1 LIMIT 20", [WORKER_ONLY_CASE ?? null]);
    for (const { id } of rows) {
      if (stopping) break;
      const result = await handleCase(pool, id, options);
      if (WORKER_TEST_LOG) writeSync(1, `=${id} ${result}\n`);
    }
  } catch (error) {
    // Most likely the database can't be reached. Nothing is lost: the record is there when it comes back.
    console.error(`worker: ${(error as Error).name} ${(error as { code?: string }).code ?? ""}, trying again`);
  }
  if (!stopping) await new Promise((r) => setTimeout(r, poll));
}
await pool.end();
process.exit(0);
