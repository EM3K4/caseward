// Investigation: gather evidence, then apply the case's own copy of the policy.
import { tool } from "@future-agi/omega-core";
import type { Courier } from "../providers/client.ts";
import { ProviderRejected, ProviderUnreachable } from "../providers/client.ts";
import { checkPolicy, chooseRule, establishFacts, needsNoApproval, type Policy, type Remedy } from "./policy.ts";
import { addEvidence, businessName, money, moveTo, passOf, reached, say, type Case, type Session } from "./session.ts";
import type { Db } from "../db/connect.ts";

export const describe = (kind: string, amount: string | number | null, currency: string) =>
  kind === "refund" ? `a refund of ${money(amount!, currency)}` : kind === "replacement" ? "a replacement" : "a courier trace";

/** Tools the investigator may use. All read-only; none takes a case number, so it can't look at another customer's case. */
export const investigationTools = (session: Session, courier: Courier) => [
  tool({
    name: "read_order", description: "Read the order this complaint is about", inputSchema: {}, annotations: { readOnly: true },
    execute: async () => {
      await reached("during-investigation");
      return session.change(async (db, c) => {
        const o = (await db.query("SELECT item, amount::text, currency, ship_to FROM orders WHERE id = $1", [c.order_id])).rows[0];
        await addEvidence(db, c.id, "order_record", "returned", o);
        return o;
      });
    },
  }),
  tool({
    name: "read_courier", description: "Read the courier's delivery record for this order", inputSchema: {}, annotations: { readOnly: true },
    execute: async () => {
      const { order_id } = (await session.db.query("SELECT order_id FROM complaints WHERE id = $1", [session.caseId])).rows[0];
      let scans: Record<string, unknown> | null = null, unavailable = false;
      try { scans = await courier.scans(order_id); } catch (error) {
        if (!(error instanceof ProviderUnreachable || error instanceof ProviderRejected)) throw error;
        unavailable = true;
      }
      await reached("courier-read");
      const outcome = unavailable ? "unavailable" : scans ? "returned" : "not_found";
      await session.change((db, c) => addEvidence(db, c.id, "courier_scans", outcome, scans ?? {}));
      return { outcome, ...(scans ?? {}) } as any;
    },
  }),
];

/** Puts a proposal on the case, then either asks for approval or, where the case's policy allows it, goes ahead. */
export async function propose(db: Db, c: Case, kind: Remedy, reasoning: string, ruleId: string | null, proposedBy: string | null) {
  const order = (await db.query("SELECT amount, currency FROM orders WHERE id = $1", [c.order_id])).rows[0];
  const policy = (await db.query<{ contents: Policy }>("SELECT contents FROM case_policies WHERE complaint_id = $1", [c.id])).rows[0]!.contents;
  const business = await businessName(db, c.id), amount = kind === "refund" ? order.amount : null, pass = await passOf(db, c.id);
  const proposal = (await db.query("INSERT INTO proposals (complaint_id, round, evidence_version, pass, kind, amount, rule_id, reasoning, proposed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
    [c.id, c.round, c.evidence_version, pass, kind, amount, ruleId, reasoning, proposedBy])).rows[0].id;
  if (!proposedBy && needsNoApproval(policy, kind, amount === null ? null : Number(amount))) {
    await startAction(db, c, proposal);
    return "policy permits it";
  }
  await moveTo(db, c.id, "AWAITING_APPROVAL");
  await say(db, c.id, kind === "courier_trace" ? "staff" : "managers", `approve:${proposal}`, `Approval needed: ${describe(kind, amount, order.currency)}. ${reasoning}`);
  await say(db, c.id, "customer", `waiting:${proposal}`, `We've finished checking and sent our recommendation to ${business}. Your case is now waiting on ${business} to decide. Nothing has been approved yet.`);
  return "approval needed";
}

export async function startAction(db: Db, c: Case, proposal: string) {
  await moveTo(db, c.id, "ACTION_IN_PROGRESS"); // the database checks permission here, again when the action is created, and again just before it is sent
  // The database adds the dispatcher's copy in the same transaction. Nothing more is needed, and nothing more is possible, from here.
  await db.query("INSERT INTO actions (complaint_id, proposal_id) VALUES ($1, $2)", [c.id, proposal]);
}

export const decide = (session: Session) => session.change(async (db, c) => {
  if (c.status !== "INVESTIGATING") return { already: c.status };
  const order = (await db.query("SELECT ship_to FROM orders WHERE id = $1", [c.order_id])).rows[0];
  const evidence = (await db.query("SELECT id, source, source_kind, outcome, payload FROM evidence WHERE complaint_id = $1 ORDER BY id", [c.id])).rows;
  const saved = (await db.query("SELECT version, contents FROM case_policies WHERE complaint_id = $1", [c.id])).rows[0];
  const policy = checkPolicy(saved.contents), facts = establishFacts(evidence as any, order), rule = chooseRule(policy, facts), business = await businessName(db, c.id);

  for (const fact of facts) {
    const id = (await db.query("INSERT INTO findings (complaint_id, kind, statement) VALUES ($1, $2, $3) RETURNING id", [c.id, fact.kind, fact.statement])).rows[0].id;
    for (const e of fact.evidence) await db.query("INSERT INTO finding_evidence VALUES ($1, $2)", [id, e]);
  }
  const summary = facts.map((f) => f.statement).join(" ");
  const toPerson = async (why: string) => {
    await moveTo(db, c.id, "HUMAN_REVIEW");
    await say(db, c.id, "staff", `review:${await passOf(db, c.id)}`, `A person needs to look at this case. ${why} What we know: ${summary}`);
    await say(db, c.id, "customer", `review:${await passOf(db, c.id)}`, `We couldn't settle this from the records alone, so we've asked ${business} to have a person look at it. Your case is now waiting on ${business}.`);
    return { outcome: "human_review", rule: rule?.id ?? null };
  };

  const earlier = (await db.query("SELECT kind, status, round FROM actions WHERE order_id = $1", [c.order_id])).rows, closed = (await db.query("SELECT order_closed($1) AS why", [c.order_id])).rows[0].why;
  if (!rule) return toPerson(`Policy version ${saved.version} has no rule that fits.`);
  if (rule.then === "human_review") return toPerson(`Policy rule "${rule.id}" asks for a person.`);
  if (rule.then === "ask_customer") {
    if (evidence.some((e) => e.source === "customer_reply")) return toPerson("The customer has already answered, and the policy has no next step.");
    await moveTo(db, c.id, "NEEDS_INFO");
    await say(db, c.id, "customer", `question:${await passOf(db, c.id)}`, `${rule.question} Your case is waiting on your answer.`);
    return { outcome: "ask_customer", rule: rule.id };
  }
  if (rule.then !== "courier_trace" && closed) return toPerson(closed === "settled" ? "This order already had a refund or replacement." : "CASEWARD already used its one chance to send something for this order, so it won't send anything more. Before paying the customer another way, look for that earlier request in the payment provider's records.");
  if (rule.then === "courier_trace" && earlier.some((a) => a.kind === "courier_trace" && a.status === "SETTLED" && a.round === c.round)) return toPerson("The courier has already been asked to trace this parcel.");
  await reached("before-proposal-saved");
  return { outcome: await propose(db, c, rule.then, `${summary} Policy version ${saved.version}, rule "${rule.id}".`, rule.id, null), rule: rule.id };
});
