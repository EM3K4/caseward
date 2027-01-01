// The real dispatcher in a process of its own, without a worker, for the tests only. It can be killed or frozen at a named moment.
import { writeSync } from "node:fs";
import { openPool } from "../../src/db/connect.ts";
import { programVersion } from "../../src/db/upgrades.ts";
import { createDispatcher, dispatchPool } from "../../src/dispatch/dispatcher.ts";
import { paymentsClient } from "../../src/dispatch/payments.ts";
import { withLimits } from "../../src/run/limits.ts";

const { SUPERVISOR_URL, DISPATCHER_URL, PROVIDER_URL, PROVIDER_TOKEN, PROVIDER_NAME, LIMITS, KILL_AT, PAUSE_AT, PAST_LAST_CHECK } = process.env;
const limits = withLimits(LIMITS), parent = openPool(SUPERVISOR_URL!, "test", 1), say = (line: string) => writeSync(1, line + "\n");
process.on("message", () => {}); // keeps the channel open
let epoch: string | null = null, renewed = 0, pausing = PAUSE_AT;
for (; !epoch; await new Promise((r) => setTimeout(r, 50))) { renewed = performance.now(); epoch = (await parent.query("SELECT caseward.lead('test', $1, $2) AS e", [programVersion, limits.lease])).rows[0].e; if (epoch) break; }
const timer = setInterval(async () => { const asked = performance.now(); try { if ((await parent.query("SELECT caseward.keep_lead($1, $2, $3) AS e", [epoch, programVersion, limits.lease])).rows[0].e) renewed = asked; else { say("! no longer leads"); clearInterval(timer); } } catch { /* the lead runs out by itself */ } }, limits.renew);
const d = createDispatcher({
  pool: dispatchPool(DISPATCHER_URL!, limits), epoch: epoch!, provider: PROVIDER_NAME!, payments: paymentsClient(PROVIDER_URL!, PROVIDER_TOKEN!, limits.send), limits, leading: () => performance.now() - renewed < limits.lease - limits.grace, log: (l) => say(`! ${l}`),
  reached: async (point) => { say(`@${point}`); if (point === KILL_AT) process.kill(process.pid, "SIGKILL"); if (point === pausing) { pausing = undefined; await new Promise((r) => process.once("message", r)); } },
  ...(PAST_LAST_CHECK ? { inTime: () => true } : {}), // as if it was frozen in the instant between its last check and the first byte
});
say("@leading"); await d.begin(); await d.run(); say("@ended"); process.exit(0);
