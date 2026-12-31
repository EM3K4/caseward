// What follows from people: approvals, decisions, answers, and silence.
import { codeOf, refusal } from "../db/connect.ts";
import type { Provider } from "../providers/client.ts";
import { describe, propose, startAction } from "./investigate.ts";
import { backToInvestigation, currentAction, toPerson } from "./remedy.ts";
import { businessName, moveTo, passOf, reached, say, type Session } from "./session.ts";

/** Reminders, then escalation, while a case waits on the business. The customer is told each time. Silence never approves anything. */
export const chaseBusiness = (session: Session) => session.change(async (db, c) => {
  const r = (await db.query(`SELECT r.*, demo_now() >= opened_demo + follow_up_hours($1, 'escalate_after_hours', 72) AS escalate, round(extract(epoch FROM demo_now() - opened_demo) / 3600)::int AS hours
    FROM business_requests r WHERE complaint_id = $1 AND closed_demo IS NULL AND next_due_demo <= demo_now()`, [c.id])).rows[0];
  if (!r) return false;
  const business = await businessName(db, c.id), first = r.escalate && !r.escalated_demo, n = r.reminders + (first ? 0 : 1);
  const p = (await db.query("SELECT kind FROM proposals WHERE complaint_id = $1 ORDER BY id DESC LIMIT 1", [c.id])).rows[0];
  const waited = r.hours >= 48 ? `${Math.floor(r.hours / 24)} days` : `${r.hours} hours`, need = r.reason === "approval" ? "a decision" : "a person to review it";
  await db.query(`UPDATE business_requests SET reminders = $2, escalated_demo = CASE WHEN $3 THEN demo_now() ELSE escalated_demo END,
    next_due_demo = CASE WHEN $3 OR escalated_demo IS NOT NULL THEN demo_now() + follow_up_hours($4, 'remind_after_hours', 24)
      ELSE greatest(least(demo_now() + follow_up_hours($4, 'remind_after_hours', 24), opened_demo + follow_up_hours($4, 'escalate_after_hours', 72)), demo_now()) END WHERE id = $1`, [r.id, n, first, c.id]);
  if (first) {
    await say(db, c.id, "managers", `escalated:${r.id}`, `ESCALATED: this case has waited ${waited} for ${need}. The customer has been told.`);
    await say(db, c.id, "customer", `escalated:${r.id}`, `${business} hasn't responded for ${waited} (demo clock), so we've escalated your case to their managers. It is still waiting on ${business}. Nothing has been approved or sent.`);
  } else {
    await say(db, c.id, r.escalated_demo || (r.reason === "approval" && p?.kind !== "courier_trace") ? "managers" : "staff", `reminder:${r.id}:${n}`, `Reminder ${n}: this case has waited ${waited} for ${need}.`);
    await say(db, c.id, "customer", `reminder:${r.id}:${n}`, `Your case is still waiting on ${business}. It has been ${waited} (demo clock) and they haven't responded, so we've reminded them.`);
  }
  return true;
});

export async function handleApproval(session: Session): Promise<boolean> {
  try {
    return await session.change(async (db, c) => {
      if (c.status !== "AWAITING_APPROVAL") return true;
      const p = (await db.query("SELECT * FROM proposals WHERE complaint_id = $1 ORDER BY id DESC LIMIT 1", [c.id])).rows[0];
      const a = (await db.query("SELECT * FROM approvals WHERE proposal_id = $1", [p.id])).rows[0];
      if (p.evidence_version !== c.evidence_version) { await backToInvestigation(db, c, a?.decision === "approved"); return true; }
      if (!a) return false;
      const business = await businessName(db, c.id);
      if (a.decision === "declined") {
        await moveTo(db, c.id, "DECLINED");
        await say(db, c.id, "customer", `declined:${a.id}`, `${business} has decided not to go ahead. This does not count as resolved. If you disagree, you can tell us and we'll look again.`);
        return false;
      }
      await startAction(db, c, p.id);
      const { currency } = (await db.query("SELECT currency FROM orders WHERE id = $1", [c.order_id])).rows[0];
      await say(db, c.id, "customer", `approved:${a.id}`, `${business} has approved ${describe(p.kind, p.amount, currency)}. It has not been sent yet. That is our next step.`, [{ claim: `${p.kind} approved`, stage: "approved", approval: a.id }]);
      await reached("approval-accepted");
      return true;
    });
  } catch (error) {
    if (codeOf(error) !== refusal.notAuthorised) throw error;
    await session.change((db, c) => toPerson(db, c, "The person who approved this no longer has authority. The case needs a fresh decision.", "The decision on your case needs to be made again."));
    return true;
  }
}

export async function handleDecision(session: Session, provider: Provider): Promise<boolean> {
  const d = (await session.db.query("SELECT * FROM human_decisions WHERE complaint_id = $1 AND handled_real IS NULL", [session.caseId])).rows[0];
  if (!d) return false;
  // Someone says nothing was sent. Ask the provider one last time before believing it.
  if (d.choice === "confirm_not_sent") {
    const a = await currentAction(session.db, session.caseId);
    if (a && (await provider.find(a.provider_key)).found) {
      await session.change(async (db, c) => {
        await db.query("UPDATE human_decisions SET handled_real = now() WHERE id = $1", [d.id]);
        await say(db, c.id, "staff", `found:${d.id}`, "The provider does have a record of this action, so it will not be sent again.");
      });
      return true;
    }
  }
  return session.change(async (db, c) => {
    await db.query("UPDATE human_decisions SET handled_real = now() WHERE id = $1", [d.id]);
    if (c.status !== "HUMAN_REVIEW") return true;
    if (d.evidence_version !== c.evidence_version) {
      await say(db, c.id, "staff", `outdated:${d.id}`, "New evidence arrived after this decision was made, so it was not applied. Please look at the case again.");
      return false;
    }
    if (d.choice === "decline") {
      await moveTo(db, c.id, "DECLINED");
      await say(db, c.id, "customer", `declined:h${d.id}`, `${await businessName(db, c.id)} has reviewed your case and decided not to go ahead. This does not count as resolved. If you disagree, you can tell us and we'll look again.`);
      return false;
    }
    if (d.choice === "propose_refund" || d.choice === "propose_replacement") {
      await propose(db, c, d.choice === "propose_refund" ? "refund" : "replacement", `Suggested by a member of staff: ${d.reason}`, null, d.decided_by);
      return false;
    }
    if (d.choice === "confirm_not_sent") await db.query("UPDATE actions SET status = 'FAILED' WHERE complaint_id = $1 AND status IN ('SENDING', 'UNKNOWN')", [c.id]);
    await moveTo(db, c.id, "INVESTIGATING");
    await say(db, c.id, "customer", `again:${await passOf(db, c.id)}`, "A person has reviewed your case and asked us to check again. Your case is with CASEWARD.");
    return true;
  });
}

/** After an outcome is reported: the customer confirms, disagrees, or stays silent. Silence is UNCONFIRMED, never RESOLVED. */
export const handleCustomer = (session: Session) => session.change(async (db, c) => {
  const answers = (await db.query("SELECT answer FROM confirmations WHERE complaint_id = $1 AND round = $2", [c.id, c.round])).rows.map((r) => r.answer);
  if (answers.includes("not_fixed")) {
    await moveTo(db, c.id, "REOPENED");
    await say(db, c.id, "customer", `reopened:${c.round}`, "Thank you for telling us. We've reopened your case and we're looking at it again. It is with CASEWARD.");
    return true;
  }
  if (answers.includes("fixed") && c.status !== "RESOLVED") {
    await moveTo(db, c.id, "RESOLVED");
    await say(db, c.id, "customer", `resolved:${c.round}`, "Thank you for confirming. Your case is now resolved. You can reopen it if anything changes.");
    return false;
  }
  if (c.status === "AWAITING_CUSTOMER" && (await db.query("SELECT waiting_since_demo + follow_up_hours(id, 'confirm_within_hours', 168) <= demo_now() AS silent FROM complaints WHERE id = $1", [c.id])).rows[0].silent) {
    await moveTo(db, c.id, "UNCONFIRMED");
    await say(db, c.id, "customer", `unconfirmed:${c.round}`, "We haven't heard from you, so we've recorded this as unconfirmed, not resolved. Tell us any time whether it was sorted.");
  }
  return false;
});

export const handleAnswer = (session: Session) => session.change(async (db, c) => {
  if (c.status !== "NEEDS_INFO") return true;
  const { answered, silent } = (await db.query(`SELECT EXISTS (SELECT 1 FROM evidence WHERE complaint_id = $1 AND source_kind = 'customer' AND at_demo > c.waiting_since_demo) AS answered,
    c.waiting_since_demo + follow_up_hours($1, 'confirm_within_hours', 168) <= demo_now() AS silent FROM complaints c WHERE id = $1`, [c.id])).rows[0];
  if (answered) { await moveTo(db, c.id, "INVESTIGATING"); return true; }
  if (silent) await toPerson(db, c, "The customer hasn't answered our question. Someone needs to decide what happens next.", "We haven't had an answer to our question.");
  return false;
});
