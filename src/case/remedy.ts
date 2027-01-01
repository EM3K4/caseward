// The worker's part in an action: taking in what the dispatcher recorded, and telling people. It can't send anything or say that anything was sent.
//   INTENDED -> SENDING -> CONFIRMED -> SETTLED, or UNKNOWN, FAILED (clearly refused), CANCELLED (never sent), NOT_EXECUTED (per the provider, through a manager)
// Every step after INTENDED is the dispatcher's. See src/dispatch and src/db/upgrades/004-dispatch.sql.
import type { Db } from "../db/connect.ts";
import { describe } from "./investigate.ts";
import { businessName, lasting, moveTo, passOf, reached, say, type Case, type Session } from "./session.ts";

export type Action = { action_key: string; provider_key: string; complaint_id: string; order_id: string; round: number; proposal_id: string; kind: string; amount: string | null; status: string; provider_ref: string | null; held: string | null; news: boolean };

export const currentAction = async (db: Db, caseId: string): Promise<Action | undefined> =>
  (await db.query<Action>("SELECT a.*, o.held, o.news FROM actions a JOIN action_outbox o USING (action_key) JOIN complaints c ON c.id = a.complaint_id AND c.round = a.round WHERE a.complaint_id = $1 ORDER BY a.proposal_id DESC LIMIT 1", [caseId])).rows[0];
/** The dispatcher still has it, and nothing needs saying yet. */
export const inHand = (a: Action) => a.status === "INTENDED" || a.status === "SENDING" || (a.status === "UNKNOWN" && a.held === null);

const wording = async (db: Db, a: Action) => describe(a.kind, a.amount, (await db.query("SELECT currency FROM orders WHERE id = $1", [a.order_id])).rows[0].currency);
const partyFor = (a: Action) => (a.kind === "courier_trace" ? "courier" : "payment provider");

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

const neverSent: Record<string, string> = {
  not_authorised: "The person who approved this no longer has authority, so nothing was sent. The case needs a fresh decision.",
  could_not_send: "The provider could not be reached after several tries. Nothing was sent. The case needs a fresh decision.",
  already_used: "CASEWARD already used its one chance to send something for this order, so nothing was sent now. If money is still owed, settle it with the payment provider directly and record it here.",
};
const unclear = "We can't tell whether the last action went through, and it won't be sent again. A manager must ask the provider what happened and record the answer, with the provider's reference.";

/** Takes in what the dispatcher recorded about the current action. Repeating it changes nothing. */
export async function takeResult(session: Session): Promise<{ status: string }> {
  await reached("before-result-taken");
  const result = await session.change(async (db, c) => {
    const a = await currentAction(db, c.id);
    if (!a) throw new Error("the case has no action to follow");
    const going = c.status === "ACTION_IN_PROGRESS", promised = (await db.query("SELECT 1 FROM commitments WHERE action_key = $1", [a.action_key])).rows[0];
    if (a.status === "SETTLED" && promised) return a; // checkOutcome reports it, and only then is it old news
    if (a.news) await db.query("SELECT news_read($1, $2)", [c.id, a.action_key]);
    if (a.status === "CONFIRMED" || a.status === "SETTLED") {
      if (promised) return a;
      lasting(db);
      if (c.status !== "FOLLOWING_UP") await moveTo(db, c.id, "FOLLOWING_UP");
      const what = await wording(db, a), party = partyFor(a), due = (await db.query("INSERT INTO commitments (complaint_id, action_key, promise, owner, due_demo) VALUES ($1, $2, $3, $4, demo_now() + follow_up_hours($1, 'settle_within_hours', 72)) RETURNING due_demo", [c.id, a.action_key, `Complete ${what}`, a.kind === "courier_trace" ? "courier" : "payment_provider"])).rows[0].due_demo as Date;
      if (a.status === "CONFIRMED") await say(db, c.id, "customer", `sent:${a.action_key}`, `We've requested ${what} (reference ${a.provider_ref}). The ${party} has accepted it but it isn't complete yet. Your case is waiting on the ${party}. We'll check by ${due.toISOString().slice(0, 10)}.`, [{ claim: `${a.kind} requested and accepted`, stage: "executed", action: a.action_key }]);
    } else if (a.status === "UNKNOWN" && a.held && going) {
      await toPerson(db, c, unclear, "We can't yet confirm whether the last step went through, and we won't risk guessing.");
    } else if (a.status === "CANCELLED" && going) {
      if (a.held && a.held in neverSent) await toPerson(db, c, neverSent[a.held]!, "The decision on your case needs to be made again.");
      else await backToInvestigation(db, c, true);
    } else if (a.status === "FAILED" && going) {
      await toPerson(db, c, `The provider refused ${await wording(db, a)}. Nothing was sent.`, "The approved step couldn't be completed.");
    } else if (a.status === "NOT_EXECUTED") {
      await say(db, c.id, "staff", `not-executed:${a.action_key}`, `According to the provider, ${await wording(db, a)} was not carried out. CASEWARD won't send it again, because an earlier request can't be ruled out. Settle it with the provider directly, then record that here.`);
      await say(db, c.id, "customer", `not-executed:${a.action_key}`, `${await businessName(db, c.id)} checked with the ${partyFor(a)}, and ${await wording(db, a)} did not go through. They need to arrange it directly. Your case stays open and is waiting on them.`);
    }
    return a;
  });
  await reached("after-result-recorded");
  return { status: result.status };
}

/** Reads the outcome back from the record. An accepted request is not a completed one. */
export async function checkOutcome(session: Session): Promise<{ status: "settled" | "waiting" | "overdue" }> {
  await reached("during-verification");
  return session.change(async (db, c) => {
    const a = await currentAction(db, c.id);
    if (!a || !["CONFIRMED", "SETTLED"].includes(a.status)) return { status: "waiting" as const };
    const promise = (await db.query("SELECT id, status, due_demo <= demo_now() AS overdue FROM commitments WHERE action_key = $1", [a.action_key])).rows[0];
    if (!promise) return { status: "waiting" as const };
    if (a.news) await db.query("SELECT news_read($1, $2)", [c.id, a.action_key]);
    if (a.status === "SETTLED") {
      if (!["FOLLOWING_UP", "HUMAN_REVIEW"].includes(c.status)) return { status: "settled" as const };
      lasting(db);
      // Either the provider's own report, or what a manager learned from it
      const proof = (await db.query("SELECT id, source, payload FROM evidence WHERE complaint_id = $1 AND payload->>'ref' = $2 AND ((source = 'action_provider' AND payload->>'status' = 'settled') OR (source = 'provider_confirmation' AND payload->>'finding' IN ('carried_out', 'settled_directly'))) ORDER BY id LIMIT 1", [c.id, a.provider_ref])).rows[0];
      if (!proof) throw new Error("the action is settled but nothing on record shows it");
      if (promise.status === "OPEN") await db.query("UPDATE commitments SET status = $2, evidence_id = $3 WHERE id = $1", [promise.id, promise.overdue ? "MISSED" : "KEPT", proof.id]);
      if (a.kind === "courier_trace") await moveTo(db, c.id, "INVESTIGATING");
      else {
        if (c.status === "HUMAN_REVIEW") await moveTo(db, c.id, "FOLLOWING_UP");
        await moveTo(db, c.id, "AWAITING_CUSTOMER");
        const what = await wording(db, a), business = await businessName(db, c.id);
        const told = proof.source === "action_provider" ? `The ${partyFor(a)} reports ${what} as complete` : proof.payload.finding === "settled_directly" ? `${business} tells us it has settled ${what} directly and it is recorded as complete` : `${business} checked with the ${partyFor(a)}, which reports ${what} as complete`;
        await say(db, c.id, "customer", `verified:${a.action_key}`, `${told} (reference ${a.provider_ref}). Please check and tell us whether it's sorted. Your case is waiting on your answer, and it stays open until then.`, [{ claim: `${a.kind} completed`, stage: "verified", action: a.action_key }]);
      }
      return { status: "settled" as const };
    }
    if (!promise.overdue) return { status: "waiting" as const };
    if (promise.status === "OPEN") {
      await db.query("UPDATE commitments SET status = 'MISSED' WHERE id = $1", [promise.id]);
      if (c.status === "FOLLOWING_UP") await toPerson(db, c, `${await wording(db, a)} was not confirmed complete by its due date. The provider accepted it (reference ${a.provider_ref}), but nothing shows it as complete. Someone needs to chase it.`, "The last step wasn't completed on time.");
    }
    return { status: "overdue" as const };
  });
}
