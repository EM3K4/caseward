// Workers killed at random moments. The points reached are reported, because kills that all land during start-up would prove little.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { parallel, startWorker, steps, until, world, type World } from "./helpers.ts";

let w: World, dispatcher: ReturnType<World["keepDispatching"]>;
before(async () => { w = await world(); dispatcher = w.keepDispatching(); });
after(async () => { await dispatcher?.stop(); await w?.close(); });
const { approved, isAt, finish, exactlyOne } = steps(() => w);

test(`${parallel === 1 ? "four" : "twelve"} cases, workers killed at random moments: one refund each`, { concurrency: true }, async (t) => {
  const where: Record<string, number> = {}, begun = (x: ReturnType<typeof startWorker>) => until("the worker to start", () => x.points().length > 0);
  // Time one undisturbed run, so the kills spread over the whole of it on a fast or a slow machine
  const trial = await approved(), steady = startWorker(w, trial.id); await begun(steady); const from = Date.now();
  await until("an undisturbed run", isAt(trial.id, "FOLLOWING_UP")); const usual = Date.now() - from; await steady.stop();
  await Promise.all(Array.from({ length: Math.min(parallel, 3) }, async () => {
    for (let i = 0; i < 4; i++) {
      const c = await approved();
      for (let k = 0; k < 3; k++) { const x = startWorker(w, c.id); await begun(x); await new Promise((r) => setTimeout(r, Math.random() * usual)); await x.stop(); const at = x.points().at(-1) ?? "none"; where[at] = (where[at] ?? 0) + 1; }
      await finish(c); await exactlyOne(c);
    }
  }));
  t.diagnostic(`last point reached before each kill: ${JSON.stringify(where)}; an undisturbed run took ${usual} ms`);
  assert.ok(Object.keys(where).length >= 3, "the kills must land in different places");
});
