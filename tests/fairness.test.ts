// More cases are waiting than are taken at once. None may be forgotten, however often the others come round again.
// Found on the hosted services on 2 January: with 22 cases due, the same 20 were looked at every second, and an approved refund was never started.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { patience, startWorker, steps, until, world, type World } from "./helpers.ts";

describe("nobody is forgotten", { concurrency: false }, () => {
  let w: World; const followed: { id: string; orderId: string }[] = [], turns = async () => new Map((await w.rows("SELECT id, owner_epoch FROM complaints")).map((r) => [r.id as string, Number(r.owner_epoch)]));
  before(async () => { w = await world(); for (let i = 0; i < 24; i++) { const c = await steps(() => w).approved(); await w.run(c.id); assert.equal(await w.status(c.id), "FOLLOWING_UP"); followed.push(c); } });
  after(() => w?.close());

  test("24 refunds are being followed up, and are due again at once: a new approval is still started, and each of the 24 still gets its turn", async () => {
    const c = await steps(() => w).approved(), was = await turns(), worker = startWorker(w, undefined, { pollMs: 1 });
    try {
      await until("the approved refund to be started", steps(() => w).isAt(c.id, "ACTION_IN_PROGRESS"));
      await until("every other case to be looked at twice more", async () => { const now = await turns(); return followed.every((f) => now.get(f.id)! >= was.get(f.id)! + 2); });
    } finally { await worker.stop(); }
    await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 });
  });

  test("a customer writes in one of the 24: it goes before the routine looks", async () => {
    const last = followed.at(-1)!; await w.admin.query("UPDATE caseward.complaints SET next_try_real = now() - interval '1 hour'"); await w.customerReply(w.web, "cu1", last.id, "Any news?");
    const worker = startWorker(w, undefined); try { await until("the worker to finish a case", () => /^=/m.test(worker.output())); } finally { await worker.stop(); }
    assert.equal(/^=(\S+)/m.exec(worker.output())![1], last.id);
  });

  test("the customers of all 24 keep writing, without a pause: a new approval is still started, and so is every other case's turn", async () => {
    const c = await steps(() => w).approved(); let on = true, written = 0; const worker = startWorker(w, undefined, { pollMs: 1 });
    const writing = (async () => { while (on) for (const f of followed) { if (!on) break; await w.customerReply(w.web, "cu1", f.id, "Any news?"); written++; } })();
    try { await until("the approved refund to be started", steps(() => w).isAt(c.id, "ACTION_IN_PROGRESS")); const was = await turns(); await until("every other case to have a turn", async () => { const now = await turns(); return followed.every((f) => now.get(f.id)! > was.get(f.id)!); }); }
    finally { on = false; await writing; await worker.stop(); } assert.ok(written > 24, String(written));
    await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 });
  });

  // The test above passes on a fast machine even if some are forgotten. This one counts rounds instead: everybody has written again before the worker reads its list again
  test("round by round, however fast the machine: every case that the worker has looked at gets a new message before the next round, and still nobody is forgotten", async () => {
    const c = await steps(() => w).approved(); for (const f of followed) await w.customerReply(w.web, "cu1", f.id, "Any news?");
    const worker = startWorker(w, undefined, { pollMs: 1_500 * patience }), seen: string[] = []; // the pause between two rounds
    const looked = async () => { const all = [...worker.output().matchAll(/^=(\S+) /gm)].map((m) => m[1]!); for (const id of all.slice(seen.length)) { seen.push(id); if (id !== c.id) await w.customerReply(w.web, "cu1", id, "Any news?"); } return Math.max(...followed.map((f) => seen.filter((id) => id === f.id).length)) >= 4; };
    try { await until("four rounds", looked); } finally { await worker.stop(); }
    assert.deepEqual([...followed.map((f) => [f.orderId, f.id]), ["the approved refund", c.id]].filter(([, id]) => !seen.includes(id!)).map(([name]) => name), [], "without a single turn in four rounds");
    assert.equal(await w.status(c.id), "ACTION_IN_PROGRESS"); await w.run(c.id); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 });
  });

  test("the dispatcher, with 24 accepted refunds to ask about: a new one is still sent", async () => {
    const c = await steps(() => w).approved(); await w.work(c.id); for (let i = 0; i < 3; i++) await w.dispatch();
    assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 });
  });
});
