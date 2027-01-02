// Repeat protection has two halves. CASEWARD must send the same request identifier every time, and the provider must treat it as one request.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import type { Payments, Request } from "../src/dispatch/payments.ts";
import { parallel, patience, refusedWith, startProvider, steps, world, type Kind, type Provider, type World } from "./helpers.ts";

/** The trial that a provider must pass before it may be connected: the same request again, many at once, and after a lost reply. Gives the refunds made in each. */
const trial = async (p: Provider, name: string) => {
  const ask = (n: number): Request => ({ key: `${name}:${n}`, kind: "refund", orderId: `${name}-${n}`, amount: 1499, currency: "INR" }), send = (n: number) => p.payments.send(ask(n), () => true), made = async (n: number) => (await p.ledger(`${name}-${n}`)).length;
  await send(1); await send(1); await Promise.all(Array.from({ length: 8 }, () => send(2)));
  await p.mode({ loseReply: true }); assert.equal((await send(3)).how, "unclear"); await p.mode({ loseReply: false }); await send(3);
  return [await made(1), await made(2), await made(3)];
};

describe("repeat protection", { concurrency: parallel }, () => {
  describe("CASEWARD's half", { concurrency: false }, () => {
    let w: World; before(async () => { w = await world({}, undefined, "simulated-keys-only"); }); after(() => w?.close());
    test("every retry carries the same identifier and the same request, whichever dispatcher sends it, and one refund is made", async () => {
      const sent: string[] = [], payments: Payments = { ...w.provider.payments, send: (r, mayStart) => { sent.push(JSON.stringify(r)); return w.provider.payments.send(r, mayStart); } };
      const c = await steps(() => w).approved(), other = await steps(() => w).approved(); await w.work(c.id); await w.provider.mode({ loseReply: true });
      for (let i = 0; i < 4; i++) { await w.dispatch({ onlyCase: c.id, payments }); assert.equal((await w.action(c.id)).status, "UNKNOWN"); } // a new dispatcher each time
      await w.provider.mode({ loseReply: false }); await w.dispatch({ onlyCase: c.id, payments }); assert.notEqual((await w.action(c.id)).status, "UNKNOWN");
      assert.equal(sent.length, 5); assert.equal(new Set(sent).size, 1, "the same identifier, order, amount and currency"); assert.deepEqual(await w.provider.count(c.orderId), { requests: 5, refunds: 1 });
      const permits = await w.rows("SELECT provider_key, fingerprint, leader_epoch FROM send_permits s JOIN actions a USING (action_key, provider_key) WHERE a.complaint_id = $1", c.id);
      assert.equal(permits.length, 5); assert.equal(new Set(permits.map((p) => `${p.provider_key} ${p.fingerprint}`)).size, 1); assert.equal(new Set(permits.map((p) => p.leader_epoch)).size, 5);
      await w.work(other.id); await w.dispatch({ onlyCase: other.id, payments }); assert.equal(sent.length, 6); assert.notEqual(JSON.parse(sent[5]!).key, JSON.parse(sent[0]!).key, "another complaint never shares it");
    });
    test("nobody can change the identifier between tries, not even the database's owner", async () => {
      const c = await steps(() => w).approved(); await w.work(c.id); await w.provider.mode({ loseReply: true }); await w.dispatch({ onlyCase: c.id }); await w.provider.mode({ loseReply: false }); const key = (await w.action(c.id)).action_key;
      for (const [code, sql] of [["CW004", "UPDATE caseward.actions SET provider_key = 'new' WHERE action_key = $1"], ["CW004", "UPDATE caseward.action_outbox SET request = request || '{\"key\": \"new\"}' WHERE action_key = $1"], ["CW002", "UPDATE caseward.send_permits SET provider_key = 'new' WHERE action_key = $1"]] as const) assert.equal(await refusedWith(w.admin.query(sql, [key])), code, sql);
    });
  });

  describe("the provider's half: the trial", { concurrency: false }, () => {
    for (const [kind, passes] of [["simulated", true], ["simulated-keys-only", true], ["simulated-lookup-only", false], ["simulated-neither", false]] as [Kind, boolean][]) test(`${kind} ${passes ? "passes: one refund each time" : "fails: it pays again, so as a real provider it could never be connected"}`, async () => {
      const p = await startProvider(undefined, kind); try { const made = await trial(p, kind); if (passes) assert.deepEqual(made, [1, 1, 1]); else assert.deepEqual(made, [2, 8, 2]); } finally { p.stop(); }
    });
  });

  describe("a real provider can't slip past the rule", { concurrency: false }, () => {
    let w: World; before(async () => { w = await world(); }); after(() => w?.close());
    test("the database knows a simulated provider by its name: a real one can't be marked as simulated, nor the reverse", async () => {
      const add = (name: string, simulated: boolean) => refusedWith(w.admin.query("INSERT INTO caseward.payment_providers (name, account, simulated, protected_for, lookup, repeats_tried) VALUES ($1, 'x', $2, '24 hours', true, 'Tried')", [name, simulated]));
      assert.equal(await add("realpay", true), "23514"); assert.equal(await add("simulated-2", false), "23514"); assert.equal(await add("simulated2", true), "23514");
    });
    for (const [name, url] of [["simulated", "https://payments.example"], ["simulated-neither", "http://10.0.0.9:80"], [undefined, "http://127.0.0.1.payments.example"]] as const) test(`CASEWARD won't start with ${name ?? "no name"} at ${url}: a simulated provider runs on this machine`, async () => {
      const child = fork(fileURLToPath(new URL("../src/run/start.ts", import.meta.url)), { execArgv: ["--no-warnings", "--disable-sigusr1"], silent: true, env: { PATH: process.env.PATH, DATABASE_URL: w.adminUrl, PORT: "0", PROVIDER_URL: url, PROVIDER_TOKEN: "SYNTHETIC", ...(name ? { PROVIDER_NAME: name } : {}) } });
      let said = ""; for (const s of [child.stdout!, child.stderr!]) s.on("data", (d) => { said += d; }); const late = setTimeout(() => child.kill("SIGKILL"), 4_000 * patience);
      const [code] = await once(child, "exit"); clearTimeout(late); assert.equal(code, 1, `it started: ${said}`); assert.match(said, /simulated.*this machine/i);
    });
    test("a provider that the database doesn't know gets no request at all", async () => {
      const c = await steps(() => w).approved(); await w.work(c.id); await assert.rejects(w.dispatch({ onlyCase: c.id, provider: { ...w.provider, name: "realpay" as Kind } }), /nothing is known about the provider realpay/); assert.deepEqual(await w.provider.count(c.orderId), { requests: 0, refunds: 0 });
    });
  });
});
