// R4, third result: PROVIDER EXECUTION SAFETY. What the provider really did, by its own books, when the network between it and CASEWARD misbehaves.
// CASEWARD talks to the provider through a go-between that loses, delays, repeats, swaps and garbles what passes. CASEWARD doesn't know.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { paymentsClient } from "../src/dispatch/payments.ts";
import { audit, network } from "./audit.ts";
import { parallel, slowly, startProvider, steps, world, type Kind } from "./helpers.ts";

const hosted = parallel === 1, kinds: Kind[] = ["simulated", "simulated-keys-only", "simulated-lookup-only", "simulated-neither"], token = "SYNTHETIC-PAYMENT-TOKEN";
type Net = Awaited<ReturnType<typeof network>>; type Fate = ReturnType<Parameters<Net["decide"]>[0]>;
/** arrives: how many of CASEWARD's requests the provider gets if it makes one. wrongNo: the network answers "refused" in the provider's name. */
const faults: { name: string; post: Fate; arrives: 0 | 1 | 2; get?: Fate; heard?: boolean }[] = [
  { name: "nothing goes wrong", post: "pass", arrives: 1, heard: true },
  { name: "the request is lost on the way (fault point 5)", post: "lose request", arrives: 0 },
  { name: "the request arrives long after CASEWARD gave up", post: "late request", arrives: 1 },
  { name: "the provider did it, and the reply is lost (fault point 7)", post: "lose reply", arrives: 1 },
  { name: "the reply comes too late", post: "late reply", arrives: 1 },
  { name: "half a reply", post: "half a reply", arrives: 1 },
  { name: "a page of nonsense instead of the reply", post: "nonsense", arrives: 1 },
  { name: "an empty reply", post: "empty", arrives: 1 },
  { name: "the reply to somebody else's request", post: "someone else's reply", arrives: 1 },
  { name: "replies in the wrong order: an older one", post: "an older reply", arrives: 1 },
  ...(hosted ? [202, 307, 409, 503] : [201, 202, 204, 301, 307, 308, 403, 404, 408, 409, 421, 425, 429, 500, 502, 503, 504]).map((answer) => ({ name: `a go-between answers ${answer} and passes nothing on`, post: { answer }, arrives: 0 as const })),
  { name: "the reply is lost, and asking says 'no record' although there is one", post: "lose reply", arrives: 1, get: "says no record" },
  { name: "the reply is lost, and asking gives somebody else's answer", post: "lose reply", arrives: 1, get: "someone else's reply" },
  { name: "the reply is lost, and asking gives nonsense", post: "lose reply", arrives: 1, get: "nonsense" },
];

describe("R4 provider: a network that loses, delays, swaps and garbles", { concurrency: Math.min(parallel, 2) }, () => {
  for (const kind of kinds) test(`provider "${kind}"`, async (t) => {
    const keys = /^simulated(-keys-only)?$/.test(kind), look = /^simulated(-lookup-only)?$/.test(kind), w = await world({}, undefined, kind), net = await network(w.provider.url), payments = paymentsClient(net.url, token, slowly(300)), ends: Record<string, number> = {}; net.lateMs.now = slowly(700);
    try {
      for (const f of faults) {
        const c = await steps(() => w).approved(); await w.work(c.id); const dispatch = () => w.dispatch({ onlyCase: c.id, payments });
        net.decide((p) => p.method === "GET" ? f.get ?? "pass" : p.nth === 1 ? f.post : "pass"); await dispatch(); const first = await w.action(c.id);
        if (f.heard) assert.equal(first.status, "CONFIRMED", f.name); else assert.ok(first.status === "UNKNOWN", `${f.name}: ${first.status}. An outcome nobody heard is UNKNOWN`);
        // A fault in asking lasts for a while, then the network is calm. Each round is a new dispatcher
        for (let i = 0; i < 3; i++) { await w.work(c.id); await dispatch(); } net.calm(); await net.arrived(); for (let i = 0; i < 4; i++) { await w.work(c.id); await dispatch(); }
        const a = await w.action(c.id), n = await w.provider.count(c.orderId), here = `${f.name}: ${a.status} ${JSON.stringify(n)}`;
        assert.ok(n.refunds <= 1, here); if (!keys) assert.equal(n.requests, f.arrives, `${here}. One request, never repeated`);
        // Protected providers always end with the refund made once. The others do, if the request got there and the provider can be asked. Otherwise a person has it
        if (keys || f.heard || (look && f.arrives === 1)) assert.deepEqual([a.status, n.refunds], ["CONFIRMED", 1], here); else assert.deepEqual([a.status, await w.status(c.id), n.refunds], ["UNKNOWN", "HUMAN_REVIEW", f.arrives], here);
        if (a.status === "CONFIRMED") assert.equal(a.provider_ref, (await w.provider.ledger(c.orderId))[0].ref, `${f.name}: under its real reference`); const key = `${a.status} ${n.requests}/${n.refunds}`; ends[key] = (ends[key] ?? 0) + 1;
      }
      const a = await audit(w); assert.deepEqual(a.wrong, []); t.diagnostic(`evidence: ${faults.length} faults; record and requests/refunds: ${JSON.stringify(ends)}; ${a.permits} permissions, ${a.requests} requests, ${a.refunds} refunds; refunded but shown as uncertain: ${a.uncertain}`);
    } finally { await net.close(); await w.close(); }
  });

  for (const kind of kinds) test(`something on the way sends the request twice, provider "${kind}"`, async (t) => {
    const keys = /^simulated(-keys-only)?$/.test(kind), w = await world({}, undefined, kind), net = await network(w.provider.url), payments = paymentsClient(net.url, token, slowly(1_000)), twice = new Set<string>(), found: string[] = [];
    try {
      for (const fate of ["twice", "twice at once"] as const) {
        const c = await steps(() => w).approved(); await w.work(c.id); twice.add(c.orderId); net.decide((p) => p.method === "POST" && p.nth === 1 ? fate : "pass"); await w.dispatch({ onlyCase: c.id, payments }); net.calm(); await w.run(c.id);
        const n = await w.provider.count(c.orderId), permits = (await w.rows("SELECT 1 FROM send_permits s JOIN actions a USING (action_key) WHERE a.complaint_id = $1", c.id)).length; found.push(`${fate}: ${n.requests} requests, ${n.refunds} refunds`); assert.equal(permits, 1, "CASEWARD sent it once"); assert.equal(n.requests, 2);
        // THE LIMIT: only a provider that recognises the repeat can stop this. CASEWARD sent one request, and can't see the other
        assert.equal(n.refunds, keys ? 1 : 2, found.at(-1)); assert.equal((await w.action(c.id)).status, "CONFIRMED");
      }
      const a = await audit(w, { repeatedByNetwork: twice }); assert.deepEqual(a.wrong, []); t.diagnostic(`evidence: ${found.join("; ")}${keys ? "" : ". KNOWN LIMIT: without repeat protection CASEWARD can't prevent this"}`);
    } finally { await net.close(); await w.close(); }
  });
});

test("R4 provider: its guarantees, tried out one by one. This is the check any provider must pass before it is connected", async (t) => {
  for (const kind of hosted ? kinds.slice(0, 1).concat(kinds.slice(3)) : kinds) {
    const p = await startProvider(undefined, kind), keys = /^simulated(-keys-only)?$/.test(kind), look = /^simulated(-lookup-only)?$/.test(kind), about = (key: string, amount = 100) => ({ key, kind: "refund", orderId: `O-${key}`, amount, currency: "INR" }), ask = (key: string, amount = 100) => p.payments.send(about(key, amount), () => true), made = async (key: string) => (await p.ledger(`O-${key}`)).length;
    try {
      const a = await ask("one"), b = await ask("one"); assert.equal(await made("one"), keys ? 1 : 2, "the same request again"); if (keys) assert.ok(a.how === "accepted" && b.how === "accepted" && a.ref === b.ref, "a repeat gets the first answer");
      await Promise.all(Array.from({ length: 8 }, () => ask("many"))); assert.equal(await made("many"), keys ? 1 : 8, "eight at the same moment");
      if (keys) { const c = await ask("one", 999); assert.equal(c.how, "unclear", "the same key for another amount is never accepted"); assert.equal(await made("one"), 1); }
      const seen = await p.payments.find(about("one")), none = await p.payments.find(about("never")); assert.deepEqual([seen.how, none.how], look ? ["found", "not_found"] : ["unavailable", "unavailable"]);
    } finally { p.child.kill("SIGKILL"); }
  }
  t.diagnostic("evidence: repeats one after another, eight at once, the same key for another amount, and asking about a known and an unknown key. All against the SIMULATED provider: a real one must be tried in the same way");
});
