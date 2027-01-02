// What signed-in people can do. Runs with the web server's limited login. The database checks every rule again.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { inTransaction, type Db } from "../db/connect.ts";
import { checkPolicy } from "../case/policy.ts";

/** Runs work as one signed-in person: the database then shows and accepts only what that person may see and do. */
export async function as<T>(pool: pg.Pool, userId: string, work: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await inTransaction(client, async () => {
      await client.query("SELECT set_config('caseward.user_id', $1, true), set_config('search_path', 'caseward', true)", [userId]);
      return work(client);
    });
  } finally { client.release(); }
}

export const openComplaint = (pool: pg.Pool, user: string, orderId: string, words: string) => as(pool, user, async (db) => {
  const id = `C-${randomBytes(5).toString("hex")}`;
  await db.query("INSERT INTO complaints (id, order_id, customer_id, customer_words) VALUES ($1, $2, $3, $4)", [id, orderId, user, words]);
  return id;
});
export const customerReply = (pool: pg.Pool, user: string, caseId: string, text: string) => as(pool, user, (db) => db.query("INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES ($1, 'customer_reply', 'customer', $2)", [caseId, { text }]));
export const businessNote = (pool: pg.Pool, user: string, caseId: string, text: string, visibility: "shared" | "business_only") => as(pool, user, (db) => db.query("INSERT INTO evidence (complaint_id, source, source_kind, payload, visibility) VALUES ($1, 'business_note', 'business', $2, $3)", [caseId, { text }, visibility]));
export const answerOutcome = (pool: pg.Pool, user: string, caseId: string, answer: "fixed" | "not_fixed") => as(pool, user, (db) => db.query("INSERT INTO confirmations (complaint_id, customer_id, answer) VALUES ($1, $2, $3)", [caseId, user, answer]));
export const acknowledge = (pool: pg.Pool, user: string, caseId: string) => as(pool, user, (db) => db.query("INSERT INTO acknowledgements (complaint_id, user_id) VALUES ($1, $2)", [caseId, user]));
/** The person decides on one exact proposal: the one they were shown. */
export const decideProposal = (pool: pg.Pool, user: string, proposalId: string, decision: "approved" | "declined", reason: string) => as(pool, user, (db) => db.query("INSERT INTO approvals (proposal_id, decision, reason, decided_by) VALUES ($1, $2, $3, $4)", [proposalId, decision, reason, user]));
/** evidenceVersion is what the person had on screen, so a decision made on old information is refused. */
export const decideCase = (pool: pg.Pool, user: string, caseId: string, evidenceVersion: string, choice: string, reason: string) => as(pool, user, (db) => db.query("INSERT INTO human_decisions (complaint_id, evidence_version, choice, reason, decided_by) VALUES ($1, $2, $3, $4, $5)", [caseId, evidenceVersion, choice, reason, user]));
export type ProviderSaid = { finding: "carried_out" | "not_carried_out" | "settled_directly"; reference: string; toldBy: string; toldAt: Date; statement: string; /** For settled_directly: when they last looked for CASEWARD's own request in the provider's records. */ checkedAt?: Date };
/** What a manager learned from the provider about an unclear action. It settles the record. It never makes CASEWARD send anything. */
export const confirmWithProvider = (pool: pg.Pool, user: string, actionKey: string, said: ProviderSaid) => as(pool, user, (db) => db.query("INSERT INTO provider_confirmations (action_key, finding, provider_reference, told_by, told_real, statement, checked_real, given_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
  [actionKey, said.finding, said.reference, said.toldBy, said.toldAt, said.statement, said.checkedAt ?? null, user]));
export const publishPolicy = (pool: pg.Pool, user: string, businessId: string, contents: unknown) => { const policy = checkPolicy(contents); return as(pool, user, (db) => db.query("INSERT INTO policies (business_id, contents, published_by) VALUES ($1, $2, $3)", [businessId, policy, user])); };
export const advanceClock = (pool: pg.Pool, user: string, hours: number) => as(pool, user, (db) => db.query("UPDATE demo_clock SET ahead_by = ahead_by + make_interval(secs => $1)", [hours * 3600]));

const beforePaying = "CASEWARD's own request may still go through, or may already have. Look for it in the payment provider's records before arranging it another way, or it could happen twice.";
const beforePayingUnsent = "CASEWARD's own request was never sent, and it won't send another for this order. Before arranging it another way, look in the payment provider's records and say when you looked.";
const beforePayingRefused = "The payment provider refused CASEWARD's own request, and it won't send another for this order. Before arranging it another way, look in the payment provider's records and say when you looked.";

/** One case as this person may see it. A customer and a manager call the same function and get different things. */
export const viewCase = (pool: pg.Pool, user: string, caseId: string) => as(pool, user, async (db) => {
  const c = (await db.query("SELECT c.id, c.status, c.waiting_on, c.evidence_version, c.round, b.name AS business FROM complaints c JOIN businesses b ON b.id = c.business_id WHERE c.id = $1", [caseId])).rows[0];
  if (!c) return undefined;
  const { doubt, business_side } = (await db.query("SELECT case_doubt($1) AS doubt, sees_case($1, true) AS business_side", [caseId])).rows[0];
  const all = async (sql: string) => (await db.query(sql, [caseId])).rows;
  return {
    ...c,
    waitingOn: ({ customer: "the customer", business: c.business, provider: "the courier or payment provider", caseward: "CASEWARD" } as Record<string, string>)[c.waiting_on] ?? null,
    seenByBusiness: (await all("SELECT at_real FROM acknowledgements WHERE complaint_id = $1")).length > 0,
    /** Nobody can yet say whether the refund or replacement happened. A page must never show it as not done. */
    outcomeUncertain: doubt === "uncertain",
    beforePaying: !doubt || !business_side ? null : ({ uncertain: beforePaying, refused: beforePayingRefused, never_sent: beforePayingUnsent } as Record<string, string>)[doubt],
    messages: await all("SELECT audience, body FROM messages WHERE complaint_id = $1 ORDER BY id"),
    evidence: await all("SELECT source, source_kind, outcome, payload, visibility FROM evidence WHERE complaint_id = $1 ORDER BY id"),
    promises: await all("SELECT promise, owner, due_demo, status FROM commitments WHERE complaint_id = $1 ORDER BY id"),
    proposals: await all("SELECT id, kind, amount, reasoning, evidence_version FROM proposals WHERE complaint_id = $1 ORDER BY id"),
    policy: (await all("SELECT version, contents, sha256 FROM case_policies WHERE complaint_id = $1"))[0],
    history: await all("SELECT actor, what, detail, at_real, at_demo FROM complaint_events WHERE complaint_id = $1 ORDER BY id"),
  };
});
