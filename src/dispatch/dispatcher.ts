// The only part of CASEWARD that can send a refund. It runs in the parent program, and only while that parent leads.
// It decides nothing. The database gives it one numbered permission for one exact request, or doesn't. See src/db/upgrades/004-dispatch.sql.
// No page, message or worker can ask it for anything: it only reads what the database says is due.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { codeOf, openPool, refusal } from "../db/connect.ts";
import { pick, spread, type Limits } from "../run/limits.ts";
import type { Payments, Request, Sent } from "./payments.ts";

export type DispatchSetup = { dispatcherUrl: string; provider: string; payments: Payments };
type Work = { key: string; complaint: string; task: "open" | "confirmation" | "look" | "send"; number: string | null; lookup_key: string | null };
type Options = {
  pool: pg.Pool; epoch: string; provider: string; payments: Payments; limits: Limits; leading: () => boolean; log: (line: string) => void;
  /** For tests: names the exact moments where a crash matters, looks at one case only, or stands in for a process frozen just after its last check. */
  reached?: (point: string) => Promise<void>; onlyCase?: string; inTime?: (asked: Moment) => boolean;
};

// Two clocks, because a machine that is put to sleep stops one of them
type Moment = { steady: number; wall: number };
const moment = (): Moment => ({ steady: performance.now(), wall: Date.now() });
const since = (m: Moment) => Math.max(performance.now() - m.steady, Date.now() - m.wall);

const MOST = 5; // tries that settle nothing before a person is told
export const dispatchPool = (url: string, limits: Limits) => openPool(url, "caseward-dispatcher", 2, limits.database);

export function createDispatcher({ pool, epoch, provider, payments, limits, leading, log, reached = async () => {}, onlyCase, inTime = (asked) => since(asked) < limits.permit }: Options) {
  const ask = async (sql: string, ...values: unknown[]) => (await pool.query(`SELECT * FROM caseward.${sql} AS answer`, values)).rows;
  const delays = () => limits.retry.map((ms) => Math.round(spread(ms)));
  const reason = (error: unknown) => codeOf(error) ?? (error as { code?: string }).code ?? (error as Error).name; // never the message: it could hold a login
  // This one dispatcher. A lead's number isn't enough: only the dispatcher that was given a permission knows whether it used it
  const me = randomUUID();
  // What became of each request this dispatcher was permitted to send, until the database has it
  const results = new Map<string, { sent: Sent; at: Moment; request: Request }>();

  const save = async (permit: string, sent: Sent) => {
    const found = sent.how === "accepted" ? sent : undefined, mine = results.get(permit);
    const put = (s: Sent) => ask("record_send($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", epoch, me, permit, s.how, found?.ref ?? null, found?.settled ?? false, found?.result ?? null, s.why, delays(), MOST);
    try { await put(sent); } catch (error) {
      if (codeOf(error) !== "23505") throw error;
      const unclear: Sent = { how: "unclear", why: "its reference belongs to another action" }; if (mine) mine.sent = unclear; await put(unclear);
    }
    results.delete(permit);
  };

  /** This dispatcher is ending. What it still holds goes to the record, or, if it no longer leads, is kept as evidence. That gives nobody permission to send. */
  async function handInTheRest() {
    for (const began = moment(); results.size; await pause(limits.check)) {
      for (const [permit, { sent, at, request }] of results) try {
        try { await save(permit, sent); } catch (error) {
          if (!lost(error)) throw error;
          const found = sent.how === "accepted" ? sent : undefined;
          await ask("hand_in_late($1, $2, $3, $4, $5, $6, $7, $8, $9)", epoch, me, permit, request, sent.how, found?.ref ?? null, found?.settled ?? false, sent.why, Math.round(since(at)));
          results.delete(permit); log(`it no longer leads, so its answer (${sent.how}) was kept as evidence`);
        }
      } catch (error) {
        log(`its answer could not be handed in (${reason(error)})`);
        if (codeOf(error)?.startsWith("CW")) results.delete(permit); // the database has said no, and won't change its mind
      }
      if (since(began) > (hurry ? limits.grace : limits.lease * 4)) break; // the database may be away, and that may be why it lost the lead
    }
    if (results.size) log(`${results.size} answer(s) are lost. The record stays uncertain`);
  }

  async function send(key: string) {
    await reached("before-claim");
    if (!(await ask("claim_send($1, $2, $3)", epoch, key, provider))[0].answer) return;
    await reached("claimed");
    const asked = moment();
    const { permit, to_send, stopped } = (await ask("begin_send($1, $2, $3, $4, $5)", epoch, me, key, limits.permit, limits.send))[0] as { permit: string | null; to_send: Request; stopped: string | null };
    if (!permit) { if (stopped !== "lead_ending") log(`not sent (${stopped})`); return; }
    const result = { sent: { how: "unclear", why: "interrupted while sending" } as Sent, at: moment(), request: to_send }; results.set(permit, result); // whatever happens from here on, it isn't "never sent"
    await reached("permitted");
    const sent = await payments.send(to_send, () => inTime(asked));
    result.sent = sent; result.at = moment();
    await reached("answered");
    await save(permit, sent);
    log(`${sent.how === "accepted" ? "sent and accepted" : sent.how === "refused" ? "refused by the provider" : sent.how === "never_left" ? "nothing was sent" : "outcome UNKNOWN"}`);
    await reached("recorded");
  }

  async function look(key: string, lookupKey: string) {
    const seen = await payments.find({ key: lookupKey }), found = seen.how === "found" ? seen : undefined;
    await reached("looked");
    return (await ask("record_look($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", epoch, key, seen.how, found?.ref ?? null, found?.settled ?? false, found?.result ?? null, seen.why, delays(), MOST, limits.settling))[0].answer as boolean;
  }

  async function handle({ key, task, number, lookup_key }: Work) {
    if (task === "open") {
      // Given to this same dispatcher. Either its result couldn't be saved yet, or the permission's own reply never reached us, and then nothing was sent.
      return save(number!, results.get(number!)?.sent ?? { how: "never_left", why: "the permission never arrived, so nothing was sent" });
    }
    if (task === "confirmation") {
      if (lookup_key) await look(key, lookup_key); // the provider's own record comes before anyone's account of it
      return void await ask("apply_confirmation($1, $2)", epoch, number);
    }
    if (task === "look") { if (await look(key, lookup_key!)) await send(key); return; }
    return send(key);
  }

  const lost = (error: unknown) => codeOf(error) === refusal.outdatedWorker;
  /** Does everything that is due, one thing at a time. Says how much there was. */
  async function tick(): Promise<number> {
    const due = ((await ask("dispatch_work($1, $2, $3)", epoch, me, provider)) as Work[]).filter((w) => !onlyCase || w.complaint === onlyCase);
    for (const work of due) {
      if (!leading()) break;
      try { await handle(work); } catch (error) {
        if (lost(error)) throw error;
        log(`trouble with one action (${reason(error)}). It will be looked at again`);
        if (work.task === "look" || work.task === "send") await ask("dispatch_trouble($1, $2, $3, $4)", epoch, work.key, delays(), MOST).catch(() => {});
      }
    }
    return due.length;
  }

  let stopping = false, hurry = false, wake = () => {}, looked: number | undefined;
  const pause = (ms: number) => new Promise<void>((done) => { const t = setTimeout(done, ms); wake = () => { clearTimeout(t); done(); }; });
  async function round() {
    for (let bad = 0; !stopping && leading();) {
      try { await tick(); bad = 0; looked = performance.now(); } catch (error) {
        if (lost(error)) { log("it no longer leads"); return; }
        bad++; log(`the database didn't answer (${reason(error)})`);
      }
      if (!stopping) await pause(bad ? pick([limits.dispatch, limits.dispatch * 2, limits.dispatch * 5], bad) : limits.dispatch);
    }
  }
  return {
    /** Before anything else: whatever an earlier dispatcher may have sent becomes UNKNOWN. */
    begin: async () => { const n = (await ask("dispatch_begin($1, $2, $3, $4, $5)", epoch, me, provider, delays(), MOST))[0].answer as number; if (n) log(`${n} action(s) may have been sent by an earlier dispatcher: now UNKNOWN`); return n; },
    tick,
    run: async () => {
      try { await round(); } finally { await handInTheRest(); }
    },
    /** Finishes the request under way, if any, and starts no other. "now": the whole program is ending, so it can't wait long for the database either. */
    stop: (now = false) => { stopping = true; hurry ||= now; wake(); },
    lookedSecondsAgo: () => (looked === undefined ? null : Math.round((performance.now() - looked) / 1000)),
  };
}
