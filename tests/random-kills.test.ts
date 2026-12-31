// Workers killed at random moments. The points reached are reported, because kills that all land during start-up would prove little.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { parallel, startWorker, steps, until, world, type World } from "./helpers.ts";

let w: World;
before(async () => { w = await world(); });
after(() => w.close());
const { approved, finish, exactlyOne } = steps(() => w);

test(`${parallel === 1 ? "four" : "twelve"} cases, workers killed at random moments: one refund each`, { concurrency: true }, async (t) => {
  const where: Record<string, number> = {};
  await Promise.all(Array.from({ length: Math.min(parallel, 3) }, async () => {
    for (let i = 0; i < 4; i++) {
      const c = await approved();
      for (let k = 0; k < 3; k++) { const x = startWorker(w, c.id); await until("the worker to start", () => x.points().length > 0); await new Promise((r) => setTimeout(r, Math.random() * 250)); await x.stop(); const at = x.points().at(-1) ?? "none"; where[at] = (where[at] ?? 0) + 1; }
      await finish(c); await exactlyOne(c);
    }
  }));
  assert.ok(Object.keys(where).length >= 3, "the kills must land in different places");
  t.diagnostic(`last point reached before each kill: ${JSON.stringify(where)}`);
});
