// The worker process. Finds cases that need something, one at a time each, until told to stop. It holds no state of its own.
// Started by the supervisor (src/run). Tests also start it alone. Everything below runs only once Omega has loaded.
import { writeSync } from "node:fs";
import { codeOf, openPool, refusal } from "../db/connect.ts";
import { programVersion } from "../db/upgrades.ts";
import { courierClient } from "../providers/client.ts";
import { withLimits } from "../run/limits.ts";
import { handleCase, type Options } from "./driver.ts";
import { onReached } from "./session.ts";
import { during, onStage, progressAge, stageName } from "./stage.ts";

const { DATABASE_URL, COURIER_URL, WORKER_RUN, WORKER_LIMITS, WORKER_POLL_MS = "1000", WORKER_ONLY_CASE, WORKER_TEST_KILL_AT, WORKER_TEST_PAUSE_AT, WORKER_TEST_LOG } = process.env;
if (!DATABASE_URL || !COURIER_URL) { console.error("DATABASE_URL and COURIER_URL are needed"); process.exit(1); }

let pausing = WORKER_TEST_PAUSE_AT; // once
if (WORKER_TEST_LOG) onReached(async (point) => {
  writeSync(1, `@${point}\n`);
  if (point === WORKER_TEST_KILL_AT) process.kill(process.pid, "SIGKILL");
  if (point === pausing) { pausing = undefined; await new Promise((r) => process.once("message", r)); }
});

// Leaving at once is always safe, and safer than going on: the record says what was under way.
const leave = (code: number, why: string): never => { console.error(`worker: ${why}`); process.exit(code); };
const LOST = 4;

const limits = withLimits(WORKER_LIMITS), poll = Number(WORKER_POLL_MS), pool = openPool(DATABASE_URL, "caseward-worker", 6, limits.database);
let stopping = false, wake = () => {};
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { stopping = true; wake(); });
const pause = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

const options: Options = {
  courier: courierClient(COURIER_URL), pollMs: poll, workMs: limits.work, retryMs: limits.retry, stopping: () => stopping,
  owner: { run: WORKER_RUN, leaseMs: limits.lease, onLost: () => { if (WORKER_RUN) leave(LOST, "it no longer owns its case"); } },
};

if (WORKER_RUN) process.on("disconnect", () => leave(LOST, "its parent has gone"));

// This program may be older or newer than the database. Checked here, and again by the database each time a case is taken.
for (;;) {
  try { await pool.query("SELECT caseward.require_program($1)", [programVersion]); break; } catch (error) {
    if (codeOf(error)?.match(/^(CW005|42883|3F000)$/)) leave(3, `this program is made for database version ${programVersion}, and the database is at another`);
    if (stopping) process.exit(0);
    await pause(poll);
  }
}

if (WORKER_RUN) {
  const say = (message: object) => { if (process.connected) process.send!({ run: WORKER_RUN, ...message }); };
  const beat = async () => {
    say({ what: "heartbeat" });
    try { if (!(await pool.query("SELECT caseward.heartbeat($1, $2, $3) AS mine", [WORKER_RUN, stageName(), progressAge()])).rows[0].mine) leave(LOST, "it has been replaced"); } catch { /* the database is away; the parent decides */ }
  };
  onStage((stage, leftMs, progress) => say({ what: "stage", stage, leftMs, progress }));
  void beat(); setInterval(beat, limits.heartbeat);
}
if (WORKER_TEST_LOG) writeSync(1, "@started\n");

// Cases with news first, then those that have waited longest. Every case that is due, once per round: with a limit, cases that keep getting news would push the rest out for ever.
const queue = "SELECT id FROM caseward.attention JOIN caseward.complaints c USING (id) WHERE $1::text IS NULL OR id = $1 ORDER BY c.next_try_real NULLS FIRST, c.waiting_since_demo";
while (!stopping) {
  try {
    const { rows } = await during("reading the list of cases", limits.queue, () => pool.query(queue, [WORKER_ONLY_CASE ?? null]));
    for (const { id } of rows) {
      if (stopping) break;
      const result = await handleCase(pool, id, options);
      if (WORKER_TEST_LOG) writeSync(1, `=${id} ${result}\n`);
      if (WORKER_RUN && result === "outdated") leave(LOST, "it no longer owns its case");
    }
  } catch (error) {
    if (codeOf(error) === refusal.wrongVersion) leave(3, "the database has moved to another version");
    if (WORKER_RUN && codeOf(error) === refusal.outdatedWorker) leave(LOST, "it has been replaced");
    // Most likely the database can't be reached. Nothing is lost: the record is there when it comes back.
    console.error(`worker: ${(error as Error).name} ${(error as { code?: string }).code ?? ""}, trying again`);
  }
  if (!stopping) await pause(poll);
}
await pool.end();
process.exit(0);
