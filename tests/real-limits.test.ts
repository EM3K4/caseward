// The contract's own limits, not scaled down. Takes minutes, so it runs only on the hosted services, or with TEST_SLOW=1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { alive, startSupervisor, steps, until, world } from "./helpers.ts";

const run = process.env.TEST_HOSTED === "1" || process.env.TEST_SLOW === "1", minutes = 60_000;
for (const [name, pauseAt, expected, atLeast, atMost] of [["silent", undefined, "UNRESPONSIVE", 20, 45], ["hung, with a heartbeat", "before-result-taken", "STALLED", 115, 135]] as const)
  test(`real limits: a worker that is ${name} is replaced with nobody's help`, { skip: run ? false : "takes minutes; set TEST_SLOW=1 to run it here" }, async (t) => {
    const w = await world(), s = startSupervisor(w, { limits: undefined, env: { WORKER_POLL_MS: "1000", ...(pauseAt ? { WORKER_TEST_PAUSE_AT: pauseAt } : {}) } }), x = steps(() => w);
    try {
      const c = await w.newCase(); await until("a proposal", x.isAt(c.id, "AWAITING_APPROVAL"), 3 * minutes); const first = s.workerPid()!;
      if (pauseAt) { await w.approve(c.id); await until("it to hang", () => s.points().at(-1) === pauseAt, minutes); } else process.kill(first, "SIGSTOP");
      const since = Date.now(); delete s.env.WORKER_TEST_PAUSE_AT;
      await until("it to be noticed", () => s.log.some((l) => l.includes(expected)), 3 * minutes); const noticed = (Date.now() - since) / 1000;
      await until("the old process to end", () => !alive(first), minutes); const ended = (Date.now() - since) / 1000;
      if (!pauseAt) await w.approve(c.id); await until("the new worker to confirm the refund", x.isAt(c.id, "FOLLOWING_UP"), 4 * minutes); const done = (Date.now() - since) / 1000;
      await w.provider.control("settle", { orderId: c.orderId }); await until("a verified outcome", x.isAt(c.id, "AWAITING_CUSTOMER"), 2 * minutes); await x.exactlyOne(c);
      const runs = await w.rows("SELECT id, ended_why, round(extract(epoch FROM first_heartbeat_real - started_real)) AS start_s, started_real, ended_real FROM worker_runs ORDER BY id"); assert.equal(runs.length, 2); assert.ok(runs[0].ended_real <= runs[1].started_real);
      t.diagnostic(`noticed after ${noticed.toFixed(1)} s, old process ended after ${ended.toFixed(1)} s, case finished after ${done.toFixed(1)} s; starts took ${runs.map((r) => r.start_s).join(" and ")} s`);
      assert.ok(noticed >= atLeast && noticed <= atMost, `noticed after ${noticed} s`);
    } catch (error) { console.error(s.log.join("\n")); throw error; } finally { await s.stop(); await w.close(); }
  });
