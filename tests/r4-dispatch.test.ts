// R4, second result: DISPATCH SAFETY. However the senders are killed, frozen, cut off or started twice, no more requests leave than were permitted.
// "Requests" is always the provider's own count. The disasters are drawn at random from a seed, not chosen by the person who wrote the code.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { audit, random } from "./audit.ts";
import { leadAndDispatch, moment, parallel, quick, refusedWith, slowly, startDispatcher, startProgram, steps, until, world, type Kind, type World } from "./helpers.ts";

const hosted = parallel === 1, kinds: Kind[] = ["simulated", "simulated-keys-only", "simulated-lookup-only", "simulated-neither"], seed = Number(process.env.R4_SEED ?? 20270101);
const storms = 3; // at most, for each provider
const protects = (k: Kind) => /^simulated(-keys-only)?$/.test(k), answers = (k: Kind) => /^simulated(-lookup-only)?$/.test(k);
type Case = { id: string; orderId: string }; const calm = { loseReply: false, down: false, replyAfterMs: 0, executeAfterMs: 0, hideRecords: false };
const ready = async (w: World) => { const c = await steps(() => w).approved(); await w.work(c.id); assert.equal((await w.action(c.id)).status, "INTENDED"); return c; };
const clean = async (w: World, note = "") => { const a = await audit(w); assert.deepEqual(a.wrong, [], note); return a; };
/** What a truthful manager would record: what the provider's books show at this moment. */
const tellTruth = async (w: World, c: Case) => { const [e] = await w.provider.ledger(c.orderId), a = await w.action(c.id); return refusedWith(w.confirmWithProvider(w.web, "m1", a.action_key, { finding: e ? "carried_out" : "not_carried_out", reference: e?.ref ?? `TICKET-${c.orderId}-${Date.now()}`, toldBy: "Provider support", toldAt: new Date(), statement: "They looked it up" })); };
/** Calm again: whatever is left gets finished by an undisturbed dispatcher and worker. */
const settle = async (w: World, cases: Case[]) => { await w.provider.mode(calm); await leadAndDispatch(w); for (let i = 0; i < 2; i++) for (const c of cases) await w.run(c.id); };

describe("R4 dispatch: frozen at each point, replaced, then woken past its last check", { concurrency: Math.min(parallel, 2) }, () => {
  for (const kind of kinds) test(`provider "${kind}"`, async (t) => {
    const w = await world({}, undefined, kind), found: string[] = []; try {
      for (const point of ["before-claim", "claimed", "permitted", "answered", "recorded"]) {
        const c = await ready(w), old = startDispatcher(w, { pauseAt: point, pastLastCheck: true }); await until(`the dispatcher to reach ${point}`, () => old.points().at(-1) === point, slowly(30_000)); old.child.kill("SIGSTOP");
        await leadAndDispatch(w, { onlyCase: c.id }); await w.run(c.id); if (!answers(kind) && !protects(kind) && ["permitted", "answered"].includes(point)) assert.equal((await w.action(c.id)).status, "UNKNOWN");
        old.child.kill("SIGCONT"); old.child.send("carry on"); await until("the old one to end", () => old.child.exitCode !== null || old.child.signalCode !== null, slowly(30_000)); await w.run(c.id);
        const n = await w.provider.count(c.orderId); assert.ok(n.refunds <= 1, `${point}: ${n.refunds} refunds`); if (!protects(kind)) assert.ok(n.requests <= 1, `${point}: ${n.requests} requests`); found.push(`${point} ${(await w.action(c.id)).status} ${n.requests}/${n.refunds}`);
      }
      await clean(w); t.diagnostic(`evidence: record, requests/refunds: ${found.join("; ")}`);
    } finally { await w.close(); }
  });
});

describe("R4 dispatch: a storm of random disasters", { concurrency: Math.min(parallel, 2) }, () => {
  for (const [k, kind] of kinds.entries()) test(`three dispatchers, provider "${kind}"`, async (t) => {
    const w = await world({}, undefined, kind), points = ["before-claim", "claimed", "permitted", "answered", "recorded", "looked"], everyone: Case[] = [], sent = new Map<string, number>(); let through = 0; try {
     // A storm can be so bad that no refund gets through. It then shows too little, and another follows, with new orders and its own seed. Each storm must pass every check by itself
     for (let storm = 1; storm <= storms; storm++) {
      const own = seed + k + (storm - 1) * 1_000, r = random(own), did: Record<string, number> = {}, note = `storm ${storm} of at most ${storms}, seed ${own} (R4_SEED ${seed})`;
      const cases: Case[] = []; for (let i = 0; i < (hosted ? 5 : 10); i++) cases.push(await ready(w)); everyone.push(...cases);
      await w.admin.query("UPDATE caseward.action_outbox SET next_real = now() + make_interval(secs => $1 * random()) WHERE action_key IN (SELECT action_key FROM caseward.actions WHERE complaint_id = ANY($2))", [slowly(11_000) / 1000, cases.map((c) => c.id)]); // they fall due one by one, all through the storm
      const trouble = (m: object) => { void w.provider.mode(m).catch(() => {}); setTimeout(() => void w.provider.mode(calm).catch(() => {}), slowly(300 + r.below(700))).unref(); };
      type D = ReturnType<typeof startDispatcher>; const all: D[] = [], gone = (d: D) => d.child.exitCode !== null || d.child.signalCode !== null, frozen = new Set<D>();
      const start = () => { const roll = r.next(), d = startDispatcher(w, roll < 0.35 ? { killAt: r.pick(points) } : roll < 0.6 ? { pauseAt: r.pick(points), pastLastCheck: true } : { pastLastCheck: true }); all.push(d); return d; };
      for (let i = 0; i < (hosted ? 2 : 3); i++) start();
      const disasters: [string, () => Promise<unknown> | unknown][] = [
        ["kill", () => { const d = r.pick(all.filter((x) => !gone(x)).concat(all[0]!)); d.child.kill("SIGKILL"); }],
        ["freeze", () => { const d = r.pick(all.filter((x) => !gone(x)).concat(all[0]!)); if (!gone(d)) { d.child.kill("SIGSTOP"); frozen.add(d); } }],
        ["wake", () => { for (const d of frozen) if (!gone(d)) { d.child.kill("SIGCONT"); if (d.child.connected) d.child.send("carry on"); } frozen.clear(); }],
        ["cut the database lines", () => w.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename IN ('caseward_dispatcher', 'caseward_supervisor') AND datname = current_database()").catch(() => {})],
        ["provider loses replies", () => trouble({ loseReply: true })], ["provider is slow", () => trouble({ replyAfterMs: slowly(r.pick([300, 900, 1_500])) })], ["provider acts late", () => trouble({ executeAfterMs: slowly(r.pick([200, 1_000])) })], ["provider is down", () => trouble({ down: true })], ["provider hides its records", () => trouble({ hideRecords: true })],
        ["a customer writes", () => refusedWith(w.customerReply(w.web, "cu1", r.pick(cases).id, "Any news?"))], ["a manager passes on the provider's word", () => tellTruth(w, r.pick(cases))], ["a manager tries to send again", async () => { const c = r.pick(cases); return refusedWith(w.decideCase(w.web, "m1", c.id, await w.evidenceVersion(c.id), r.pick(["confirm_not_sent", "propose_refund"]), "Again")); }],
      ];
      for (const end = Date.now() + slowly(14_000); Date.now() < end; await new Promise((x) => setTimeout(x, slowly(60 + r.below(220))))) {
        const [name, act] = r.pick(disasters); did[name] = (did[name] ?? 0) + 1; await act(); if (all.filter((d) => !gone(d)).length < (hosted ? 2 : 3)) start();
      }
      await disasters[2]![1](); await new Promise((x) => setTimeout(x, slowly(1_500))); for (const d of all) await d.stop(); await settle(w, cases); const a = await clean(w, note), ends: Record<string, number> = {};
      for (const c of cases) { const n = await w.provider.count(c.orderId), key = `${(await w.action(c.id)).status} ${n.requests}/${n.refunds}`; ends[key] = (ends[key] ?? 0) + 1; through += n.refunds; if (!protects(kind)) assert.ok(n.requests <= 1, `${c.orderId}, ${note}`); }
      for (const c of everyone) { const n = (await w.provider.count(c.orderId)).requests, before = sent.get(c.id) ?? n; if (!protects(kind)) assert.equal(n, before, `${c.orderId}, from an earlier storm, was sent again; ${note}`); sent.set(c.id, n); }
      t.diagnostic(`evidence: ${note}; ${all.length} dispatchers; ${Object.values(did).reduce((x, y) => x + y, 0)} disasters ${JSON.stringify(did)}; ${a.permits} permissions, ${a.requests} requests, ${a.refunds} refunds for ${a.orders} orders in all storms; this storm's record and requests/refunds: ${JSON.stringify(ends)}; refunded but shown as uncertain: ${a.uncertain}${through ? "" : ". NO REFUND GOT THROUGH"}`);
      if (through) break;
      // Was it only bad luck? With no more disasters, a new refund must go through at once
      const c = await ready(w); await leadAndDispatch(w, { onlyCase: c.id }); await w.run(c.id); assert.equal((await w.action(c.id)).status, "CONFIRMED", `nothing goes through even in calm weather; ${note}`); assert.deepEqual(await w.provider.count(c.orderId), { requests: 1, refunds: 1 }); await clean(w, note); everyone.push(c); sent.set(c.id, 1);
     }
     assert.ok(through > 0, `none of ${storms} storms let a refund through, so they prove nothing`);
    } finally { await w.close(); }
  });
});

test("R4 dispatch: whole programs, killed, frozen and asked to stop at random while cases go through", async (t) => {
  const w = await world({}, undefined, "simulated-neither"), r = random(seed + 9), did: Record<string, number> = {}, limits = { ...quick, standby: slowly(200) }; try {
    const cases: Case[] = []; for (let i = 0; i < (hosted ? 4 : 8); i++) cases.push(await w.newCase());
    type P = ReturnType<typeof startProgram>; const all: P[] = [], gone = (p: P) => p.child.exitCode !== null || p.child.signalCode !== null, start = () => { all.push(startProgram(w, { limits })); }; start(); start();
    const managers = async () => { for (const c of cases) if (await w.status(c.id) === "AWAITING_APPROVAL") await refusedWith(w.approve(c.id)); }, finished = async (c: Case) => ["FOLLOWING_UP", "HUMAN_REVIEW", "AWAITING_CUSTOMER"].includes(await w.status(c.id));
    for (let round = 0; round < (hosted ? 4 : 7); round++) {
      await until("some program to lead", async () => { if (all.filter((p) => !gone(p)).length < 2) start(); await managers(); return (await Promise.all(all.filter((p) => !gone(p)).map((p) => p.health().catch(() => undefined)))).some((h) => h?.work.state === "ACTIVE"); }, slowly(40_000));
      for (const end = Date.now() + slowly(r.below(1_200)); Date.now() < end; await moment(60)) await managers();
      const p = r.pick(all.filter((x) => !gone(x))), what = r.pick(["SIGKILL", "SIGTERM", "SIGSTOP", "cut the database lines", "lose replies"]); did[what] = (did[what] ?? 0) + 1;
      if (what === "SIGSTOP") { p.child.kill("SIGSTOP"); await moment(4_500); p.child.kill("SIGCONT"); } else if (what === "lose replies") { await w.provider.mode({ loseReply: true }); await moment(700); await w.provider.mode({ loseReply: false }); } else if (what.startsWith("SIG")) p.child.kill(what as NodeJS.Signals);
      else await w.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename LIKE 'caseward_%' AND datname = current_database() AND application_name NOT LIKE 'test%'").catch(() => {});
    }
    await until("every case to reach a result or a person", async () => { if (all.filter((p) => !gone(p)).length < 1) start(); await managers(); for (const c of cases) if (!(await finished(c))) return false; return true; }, slowly(60_000));
    const a = await clean(w, `seed ${seed}`), ends: Record<string, number> = {}; for (const c of cases) { const n = await w.provider.count(c.orderId), key = `${await w.status(c.id)} ${(await w.action(c.id)).status} ${n.requests}/${n.refunds}`; ends[key] = (ends[key] ?? 0) + 1; assert.ok(n.requests <= 1, c.orderId); }
    t.diagnostic(`evidence: seed ${seed}; ${all.length} programs started; ${JSON.stringify(did)}; ${a.permits} permissions, ${a.requests} requests, ${a.refunds} refunds for ${a.orders} orders; ${JSON.stringify(ends)}`); assert.ok(a.refunds > 0);
  } finally { await w.close(); }
});
