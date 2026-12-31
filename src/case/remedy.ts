// Carrying out an action once, and checking it really happened.
//   INTENDED -> SENDING -> CONFIRMED -> SETTLED, or UNKNOWN, or FAILED, or CANCELLED (never sent)
// SENDING means "it may have happened". Whoever finds it in that state looks before sending again.
import { ProviderRejected, ProviderUnreachable, type Provider, type ProviderRecord } from "../providers/client.ts";
import { codeOf, refusal, type Db } from "../db/connect.ts";
import { describe } from "./investigate.ts";
import { addEvidence, businessName, lasting, moveTo, passOf, reached, say, type Case, type Session } from "./session.ts";

export type Action = { action_key: string; provider_key: string; complaint_id: string; order_id: string; round: number; proposal_id: string; kind: string; amount: string | null; status: string; provider_ref: string | null };

export const currentAction = async (db: Db, caseId: string): Promise<Action | undefined> =>
  (await db.query<Action>("SELECT a.* FROM actions a JOIN complaints c ON c.id = a.complaint_id AND c.round = a.round WHERE a.complaint_id = $1 ORDER BY a.proposal_id DESC LIMIT 1", [caseId])).rows[0];
export const unsettled = (a?: Action) => a !== undefined && ["SENDING", "UNKNOWN", "CONFIRMED"].includes(a.status);

const setStatus = (db: Db, a: Action, status: string, ref?: string) => { lasting(db); return db.query("UPDATE actions SET status = $2, provider_ref = coalesce($3, provider_ref) WHERE action_key = $1", [a.action_key, status, ref ?? null]); };
const logAttempt = (db: Db, a: Action, what: "send" | "lookup", result: string) => db.query("INSERT INTO action_attempts (action_key, what, result) VALUES ($1, $2, $3)", [a.action_key, what, result]);
const wording = async (db: Db, a: Action) => describe(a.kind, a.amount, (await db.query("SELECT currency FROM orders WHERE id = $1", [a.order_id])).rows[0].currency);

export async function toPerson(db: Db, c: Case, forStaff: string, forCustomer: string) {
  await moveTo(db, c.id, "HUMAN_REVIEW");
  const pass = await passOf(db, c.id);
  await say(db, c.id, "staff", `review:${pass}`, forStaff);
  await say(db, c.id, "customer", `review:${pass}`, `${forCustomer} We've asked ${await businessName(db, c.id)} to have a person look at it. Your case is waiting on them.`);
}

/** The approval no longer covers the facts. Nothing was sent, so it is safe to look at the case again. */
export async function backToInvestigation(db: Db, c: Case, hadApproval: boolean) {
  await moveTo(db, c.id, "INVESTIGATING");
  const pass = await passOf(db, c.id);
  await say(db, c.id, "managers", `stale:${pass}`, hadApproval ? "New evidence arrived after the approval, so that approval no longer counts. Nothing was sent. We're reviewing the case and will ask for a fresh decision." : "New evidence arrived while this was waiting for a decision. We're reviewing the case and will send an updated request.");
  await say(db, c.id, "customer", `stale:${pass}`, "New information came in, so we're checking your case again before anything goes ahead. Your case is with CASEWARD.");
}

async function confirmed(session: Session, a: Action, found: ProviderRecord, how: "send" | "lookup") {
  await session.change(async (db, c) => {
    const now = (await db.query<Action>("SELECT * FROM actions WHERE action_key = $1", [a.action_key])).rows[0]!;
    if (now.status === "CONFIRMED" || now.status === "SETTLED") return;
    await logAttempt(db, a, how, `found ${found.ref}`);
    await setStatus(db, a, "CONFIRMED", found.ref);
    await addEvidence(db, c.id, "action_provider", "returned", { ref: found.ref, status: found.status });
    if (c.status !== "FOLLOWING_UP") await moveTo(db, c.id, "FOLLOWING_UP");
    const what = await wording(db, a), due = (await db.query("INSERT INTO commitments (complaint_id, action_key, promise, owner, due_demo) VALUES ($1, $2, $3, $4, demo_now() + follow_up_hours($1, 'settle_within_hours', 72)) RETURNING due_demo", [c.id, a.action_key, `Complete ${what}`, a.kind === "refund" ? "payment_provider" : "courier"])).rows[0].due_demo as Date;
    const party = a.kind === "refund" ? "payment provider" : "courier";
    await say(db, c.id, "customer", `sent:${a.action_key}`, `We've requested ${what} (reference ${found.ref}). The ${party} has accepted it but it isn't complete yet. Your case is waiting on the ${party}. We'll check by ${due.toISOString().slice(0, 10)}.`, [{ claim: `${a.kind} requested and accepted`, stage: "executed", action: a.action_key }]);
  });
  await reached("after-result-recorded");
}

/** The provider can't be asked, or can't tell us. The action stays UNKNOWN, and nothing is sent again on a guess. */
const outcomeUnknown = (session: Session, a: Action, why: string) => session.change(async (db) => {
  await logAttempt(db, a, "lookup", why);
  await db.query("UPDATE actions SET status = 'UNKNOWN' WHERE action_key = $1 AND status = 'SENDING'", [a.action_key]);
});

const lookTwice = async (provider: Provider, key: string, pauseMs: number) => {
  const first = await provider.find(key);
  if (first.found) return first;
  await new Promise((r) => setTimeout(r, pauseMs)); // a request sent just before a crash may still be landing
  return provider.find(key);
};

export async function carryOut(session: Session, provider: Provider, lookAgainMs: number): Promise<{ status: string }> {
  await reached("before-action");
  let a = await currentAction(session.db, session.caseId);
  if (!a || !["INTENDED", "SENDING", "UNKNOWN"].includes(a.status)) return { status: a?.status ?? "none" };
  const repeat = a.status !== "INTENDED";

  if (repeat) {
    let seen: Awaited<ReturnType<Provider["find"]>>;
    try { seen = await lookTwice(provider, a.provider_key, lookAgainMs); } catch (error) { await outcomeUnknown(session, a, "could not reach the provider"); throw error; }
    await reached("after-lookup");
    if (seen.found) { await confirmed(session, a, seen.found, "lookup"); return { status: "CONFIRMED" }; }
    await outcomeUnknown(session, a, "not found");
    if (!seen.honoursKeys) {
      await session.change((db, c) => toPerson(db, c, "We can't tell whether the last action went through, and this provider doesn't protect against repeats. A manager must check with the provider before anything is sent again.", "We can't yet confirm whether the last step went through, and we won't risk guessing."));
      return { status: "UNKNOWN" };
    }
  }

  // The last gate before anything leaves CASEWARD. The database re-checks the approval, the approver's authority and the evidence.
  try {
    await session.change(async (db) => { await setStatus(db, a!, "SENDING"); });
  } catch (error) {
    const code = codeOf(error);
    if (code !== refusal.newEvidence && code !== refusal.notAuthorised) throw error;
    await session.change(async (db, c) => {
      if (repeat) return toPerson(db, c, "The earlier attempt can't be found at the provider, and its permission no longer stands. A manager must confirm that nothing was sent.", "Something changed while we were checking whether the last step went through.");
      await setStatus(db, a!, "CANCELLED");
      if (code === refusal.newEvidence) return backToInvestigation(db, c, true);
      return toPerson(db, c, "The person who approved this no longer has authority, so nothing was sent. The case needs a fresh decision.", "The decision on your case needs to be made again.");
    });
    return { status: repeat ? "UNKNOWN" : "CANCELLED" };
  }
  await reached("after-sending-mark");

  let result: ProviderRecord;
  try {
    result = await provider.send({ key: a.provider_key, kind: a.kind, orderId: a.order_id, amount: a.amount === null ? null : Number(a.amount) });
  } catch (error) {
    if (error instanceof ProviderRejected) {
      await session.change(async (db, c) => {
        await logAttempt(db, a!, "send", "refused by the provider");
        await setStatus(db, a!, "FAILED");
        await toPerson(db, c, `The provider refused ${await wording(db, a!)}. Nothing was sent.`, "The approved step couldn't be completed.");
      });
      return { status: "FAILED" };
    }
    if (error instanceof ProviderUnreachable) await outcomeUnknown(session, a, "no answer after sending");
    throw error;
  }
  await reached("after-provider-reply");
  await confirmed(session, a, result, "send");
  return { status: "CONFIRMED" };
}

/** Reads the outcome back from the provider. An accepted request is not a completed one. */
export async function checkOutcome(session: Session, provider: Provider): Promise<{ status: "settled" | "waiting" | "overdue" }> {
  const a = await currentAction(session.db, session.caseId);
  if (!a || a.status !== "CONFIRMED") return { status: a?.status === "SETTLED" ? "settled" : "waiting" };
  await reached("during-verification");
  let found: ProviderRecord | null = null;
  try { found = (await provider.find(a.provider_key)).found; } catch (error) { if (!(error instanceof ProviderUnreachable)) throw error; }

  return session.change(async (db, c) => {
    const promise = (await db.query("SELECT id, status, due_demo <= demo_now() AS overdue FROM commitments WHERE action_key = $1", [a.action_key])).rows[0];
    if (found?.status === "settled") {
      const proof = await addEvidence(db, c.id, "action_provider", "returned", { ref: found.ref, status: "settled" });
      await setStatus(db, a, "SETTLED");
      if (promise.status === "OPEN") await db.query("UPDATE commitments SET status = $2, evidence_id = $3 WHERE id = $1", [promise.id, promise.overdue ? "MISSED" : "KEPT", proof]);
      if (a.kind === "courier_trace") {
        await addEvidence(db, c.id, "courier_trace", "returned", found.result ?? {});
        await moveTo(db, c.id, "INVESTIGATING");
      } else {
        if (c.status === "HUMAN_REVIEW") await moveTo(db, c.id, "FOLLOWING_UP");
        await moveTo(db, c.id, "AWAITING_CUSTOMER");
        await say(db, c.id, "customer", `verified:${a.action_key}`, `The ${a.kind === "refund" ? "payment provider" : "courier"} reports ${await wording(db, a)} as complete (reference ${found.ref}). Please check and tell us whether it's sorted. Your case is waiting on your answer, and it stays open until then.`, [{ claim: `${a.kind} completed`, stage: "verified", action: a.action_key }]);
      }
      return { status: "settled" as const };
    }
    if (!promise.overdue) return { status: "waiting" as const };
    if (promise.status === "OPEN") {
      await db.query("UPDATE commitments SET status = 'MISSED' WHERE id = $1", [promise.id]);
      if (c.status === "FOLLOWING_UP") await toPerson(db, c, `${await wording(db, a)} was not confirmed complete by its due date. ${found ? "The provider still shows it as pending." : "The provider can't be reached or has no record."} Someone needs to chase it.`, "The last step wasn't completed on time.");
    }
    return { status: "overdue" as const };
  });
}
