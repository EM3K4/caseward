// One worker holding one case. Every write it makes carries its ownership number, and the database refuses an outdated one.
import type pg from "pg";
import { codeOf, inTransaction, refusal, type Db } from "../db/connect.ts";
import { programVersion } from "../db/upgrades.ts";
import { overdue, progress } from "./stage.ts";

export type Case = {
  id: string; order_id: string; customer_id: string; business_id: string; customer_words: string; status: string; round: number;
  evidence_version: string; waiting_on: string | null; waiting_since_demo: Date; owner_epoch: string; failures: number;
};

export type Session = {
  caseId: string;
  epoch: string;
  /** Hands out a database connection already marked with this worker's ownership. Omega's checkpoints use it too. */
  connect: () => Promise<pg.PoolClient>;
  db: Db;
  /** One all-or-nothing change to the case. The case row is locked first, so nothing can arrive in the middle. */
  change: <T>(work: (db: Db, current: Case) => Promise<T>) => Promise<T>;
  release: () => Promise<void>;
};

export type Owner = { run?: string; leaseMs?: number; onLost?: () => void };

export async function takeCase(pool: pg.Pool, caseId: string, { run, leaseMs = 30_000, onLost }: Owner = {}): Promise<Session | undefined> {
  const lock = await pool.connect();
  let epoch: string | null = null, renewed = performance.now();
  try {
    epoch = (await lock.query("SELECT caseward.take_case($1, $2, $3, $4) AS epoch", [caseId, programVersion, run ?? null, leaseMs])).rows[0].epoch;
  } catch (error) {
    lock.release(true);
    throw error;
  }
  if (epoch === null) { lock.release(); return undefined; }
  // If this connection drops, or our time as owner runs out, another worker may take the case. The ownership number then stops us.

  const connect = async () => {
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config('caseward.fence', $1, false), set_config('search_path', 'caseward', false)", [`${epoch}:${caseId}`]);
      return client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  };
  const using = async <T>(work: (client: pg.PoolClient) => Promise<T>) => {
    const client = await connect();
    try { return await work(client); } finally { client.release(); }
  };
  const db: Db = { query: (text, values) => using((client) => client.query(text, values)) };

  // Renew while the work is on time. A step past its deadline stops renewing, so a hung worker loses its case even if nothing is watching it.
  let renewing = false;
  const lost = () => { clearInterval(timer); onLost?.(); };
  const timer = setInterval(async () => {
    if (renewing) return;
    const asked = performance.now();
    if (overdue()) { if (asked - renewed >= leaseMs) lost(); return; }
    renewing = true;
    try { if ((await db.query("SELECT caseward.renew_case($1, $2) AS mine", [caseId, leaseMs])).rows[0].mine) renewed = asked; else lost(); } catch (error) {
      if (codeOf(error) === refusal.outdatedWorker || performance.now() - renewed >= leaseMs) lost();
    } finally { renewing = false; }
  }, leaseMs / 3);

  return {
    caseId, epoch, connect, db,
    change: async (work) => {
      let moved = false;
      const result = await using((client) => inTransaction(client, async () => {
        const current = (await client.query<Case>("SELECT * FROM complaints WHERE id = $1 FOR NO KEY UPDATE", [caseId])).rows[0]!;
        try { return await work(client, current); } finally { moved = changed.delete(client); }
      }));
      if (moved) progress(); // only now is it saved
      return result;
    },
    release: async () => {
      clearInterval(timer);
      await db.query("SELECT caseward.leave_case($1)", [caseId]).catch(() => {}); // if this fails, the case frees itself
      try { await lock.query("SELECT pg_advisory_unlock(hashtextextended('caseward:' || $1, 0))", [caseId]); lock.release(); } catch { lock.release(true); }
    },
  };
}

// Connections whose current transaction moved the case on. Retries, notes and repeated looks don't count.
const changed = new WeakSet<object>();
export const lasting = (db: Db) => { changed.add(db); };

/** Test hook: names the exact moments where a crash matters. Does nothing in normal running. */
export let reached: (point: string) => Promise<void> = async () => {};
export const onReached = (hook: typeof reached) => { reached = hook; };

export const moveTo = (db: Db, caseId: string, status: string) => { lasting(db); return db.query("UPDATE complaints SET status = $2 WHERE id = $1", [caseId, status]); };

type Claim = { claim: string; stage: "fact" | "approved" | "executed" | "verified"; evidence?: string; approval?: string; action?: string };
/** Saves a message once. The same key never produces a second message, however many times a step is repeated. */
export async function say(db: Db, caseId: string, audience: "customer" | "staff" | "managers", key: string, body: string, claims: Claim[] = []) {
  const { rows } = await db.query("INSERT INTO messages (complaint_id, author, audience, body, dedupe_key, at_demo) VALUES ($1, 'template', $2, $3, $4, demo_now()) ON CONFLICT (complaint_id, dedupe_key) DO NOTHING RETURNING id", [caseId, audience, body, `${audience}:${key}`]);
  if (!rows[0]) return;
  for (const c of claims) await db.query("INSERT INTO message_claims (message_id, claim, stage, evidence_id, approval_id, action_key) VALUES ($1, $2, $3, $4, $5, $6)", [rows[0].id, c.claim, c.stage, c.evidence ?? null, c.approval ?? null, c.action ?? null]);
}

export const note = (db: Db, caseId: string, what: string, detail: object = {}) =>
  db.query("INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES ($1, 'worker', $2, $3, demo_now())", [caseId, what, detail]);

export const addEvidence = async (db: Db, caseId: string, source: string, outcome: "returned" | "not_found" | "unavailable", payload: unknown): Promise<string> => {
  const saved = (await db.query("INSERT INTO evidence (complaint_id, source, source_kind, outcome, payload) VALUES ($1, $2, 'simulated', $3, $4) RETURNING id, material", [caseId, source, outcome, JSON.stringify(payload)])).rows[0];
  if (saved.material) lasting(db); // reading the same thing again isn't progress
  return saved.id;
};

/** Identifies the current stretch in this status, so repeating a step is recognised and a genuinely new pass is not. */
export const passOf = async (db: Db, caseId: string): Promise<string> =>
  (await db.query("SELECT max(id) AS id FROM complaint_events WHERE complaint_id = $1 AND what = 'status'", [caseId])).rows[0].id;

export const businessName = async (db: Db, caseId: string): Promise<string> =>
  (await db.query("SELECT b.name FROM complaints c JOIN businesses b ON b.id = c.business_id WHERE c.id = $1", [caseId])).rows[0].name;

export const money = (amount: string | number, currency: string) => `${currency} ${Number(amount).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
