// The rules for judging a worker, with the real limits from the contract and an invented clock. No processes, no waiting.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { limits } from "../src/run/limits.ts";
import { Watch } from "../src/run/watch.ts";

const s = 1_000, begin = 5 * s;
const worker = () => { const w = new Watch("7", limits, begin); return { at: (t: number) => w.judge(begin + t), beat: (t: number, run = "7") => w.hear({ run, what: "heartbeat" }, begin + t), stage: (t: number, stage: string, leftMs: number | null, progress = false, run = "7") => w.hear({ run, what: "stage", stage, leftMs, progress }, begin + t) }; };

test("the limits are the contract's, and startup is 120 seconds", () => {
  assert.deepEqual([limits.startup, limits.heartbeat, limits.silence, limits.lease, limits.renew, limits.work, limits.grace, limits.retry], [120 * s, 10 * s, 30 * s, 30 * s, 10 * s, 120 * s, 5 * s, [5 * s, 15 * s, 30 * s, 60 * s]]);
});
describe("starting", () => {
  test("silence is allowed for 120 seconds and not a moment longer", () => { const w = worker(); assert.equal(w.at(119.999 * s), undefined); assert.equal(w.at(120 * s), "TOO SLOW TO START"); });
  test("nothing said while starting buys more time", () => {
    const w = worker(); for (let t = 0; t < 120; t += 5) w.stage(t * s, "loading again", 120 * s, true);
    w.beat(100 * s, "6"); // a heartbeat from an earlier worker isn't this one's
    assert.equal(w.at(120 * s), "TOO SLOW TO START");
  });
  test("after the first heartbeat the ordinary 30 seconds apply at once, with nothing left over from the 120", () => {
    const w = worker(); w.beat(40 * s); assert.equal(w.at(69.999 * s), undefined); assert.equal(w.at(70 * s), "UNRESPONSIVE");
  });
  test("a first heartbeat at 119 seconds is in time", () => { const w = worker(); w.beat(119 * s); assert.equal(w.at(120 * s), undefined); assert.equal(w.at(149 * s), "UNRESPONSIVE"); });
});
describe("working", () => {
  test("a heartbeat isn't progress: 2 minutes on one step is a stall, however regular the heartbeats", () => {
    const w = worker(); w.beat(0); w.stage(1 * s, "working on a case", 120 * s);
    for (let t = 10; t <= 120; t += 10) { w.beat(t * s); assert.equal(w.at(t * s), undefined); }
    w.beat(121 * s); assert.equal(w.at(121 * s), "STALLED");
  });
  test("a heartbeat with nothing after it is a stall too", () => { const w = worker(); for (let t = 0; t <= 120; t += 10) w.beat(t * s); assert.equal(w.at(119 * s), undefined); assert.equal(w.at(120 * s), "STALLED"); });
  test("lasting progress gives the step its time again", () => {
    const w = worker(); w.beat(0); w.stage(0, "working on a case", 120 * s); w.stage(100 * s, "working on a case", 120 * s, true);
    for (let t = 0; t <= 220; t += 10) w.beat(t * s); assert.equal(w.at(219.9 * s), undefined); assert.equal(w.at(220 * s), "STALLED");
  });
  test("a short step has its own short limit", () => { const w = worker(); w.beat(0); w.stage(0, "asking the courier", limits.courier); w.beat(20 * s); assert.equal(w.at(19.9 * s), undefined); assert.equal(w.at(20 * s), "STALLED"); });
  test("an idle worker must keep looking for work", () => { const w = worker(); w.beat(0); w.stage(0, "waiting for work", null); for (let t = 0; t <= 120; t += 10) w.beat(t * s); assert.equal(w.at(120 * s), "STALLED"); });
  test("a worker can't grant itself more time than the limit, and nonsense is ignored", () => {
    const w = worker(); w.beat(0); w.stage(0, "working on a case", 1e12); for (let t = 0; t <= 120; t += 10) w.beat(t * s);
    const all = new Watch("7", limits, 0); for (const m of [null, 1, "heartbeat", {}, { run: "7" }, { run: "7", what: "heartbeats" }, { what: "heartbeat" }, { run: 7, what: "heartbeat" }]) all.hear(m, 1);
    assert.equal(all.heartbeat, undefined); assert.equal(w.at(120 * s), "STALLED");
  });
});
