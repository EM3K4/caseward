// Moves one case forward from wherever the record says it is. Every step can be repeated safely, so a new worker simply carries on.
import { agentStep, createOmega, createWorkflowCheckpointer, defineWorkflow, inputStep, outputStep, PostgresWorkflowRunStore, tool, toolStep, waitStep } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import type pg from "pg";
import { codeOf, refusal, type Db } from "../db/connect.ts";
import type { Provider } from "../providers/client.ts";
import { decide, investigationTools } from "./investigate.ts";
import { chaseBusiness, handleAnswer, handleApproval, handleCustomer, handleDecision } from "./people.ts";
import { carryOut, checkOutcome, currentAction, toPerson, unsettled } from "./remedy.ts";
import { limits, pick, spread } from "../run/limits.ts";
import { moveTo, note, passOf, say, takeCase, type Case, type Owner, type Session } from "./session.ts";
import { during } from "./stage.ts";

/** leaseMs is Omega's claim on a waiting workflow. How long this worker owns the case is under owner. */
export type Options = { provider: Provider; pollMs?: number; lookAgainMs?: number; leaseMs?: number; maxFailures?: number; owner?: Owner; workMs?: number; retryMs?: number[]; stopping?: () => boolean };

// Milestone 1 stand-in for the AI: always reads both sources, in order. It makes no judgement. The real model arrives in milestone 2.
const scripted = functionModel({
  id: "scripted-not-ai",
  respond: async (request) => {
    const next = ["read_order", "read_courier"][request.messages.filter((m) => m.role === "tool").length];
    return next ? { toolCalls: [{ id: next, name: next, arguments: {} }] } : { content: "Both sources read." };
  },
});

const investigation = defineWorkflow({
  id: "caseward-investigation", name: "Investigate a missing delivery",
  steps: [
    inputStep(),
    agentStep("investigate", { id: "investigator", name: "Investigator", model: "scripted-not-ai", tools: ["read_order", "read_courier"], instructions: "Read the order and the courier record." }, { inline: true, input: "Investigate this missing delivery." }),
    toolStep("decide", "decide", { arguments: {} }),
    outputStep("final", { input: { outcome: "{{nodes.decide.content}}" } }),
  ],
}).workflow;

const remedy = defineWorkflow({
  id: "caseward-remedy", name: "Carry out an action and check it",
  steps: [
    inputStep(),
    toolStep("act", "carry_out", { arguments: {} }),
    waitStep("outcome", { resumeKey: "outcome", reason: "Waiting for the provider to finish" }),
    toolStep("verify", "check_outcome", { arguments: {} }),
    outputStep("final", { input: { outcome: "{{nodes.verify.content}}" } }),
  ],
}).workflow;

async function runWorkflow(session: Session, options: Options, which: "investigation" | "remedy", key: string, resume?: Record<string, string>, afresh = false) {
  let raised: unknown; // Omega turns a failed step into a failed run; keep the real reason
  const step = (name: string, description: string, work: () => Promise<unknown>) => tool({
    name, description, inputSchema: {},
    execute: async () => { if (raised) throw raised; try { return (await work()) as any; } catch (error) { raised ??= error; throw error; } },
  });
  const guarded = investigationTools(session, options.provider).map((t) => ({ ...t, execute: async (...args: any[]) => { try { return await (t as any).execute(...args); } catch (error) { raised ??= error; throw error; } } }));
  const app = createOmega({
    tools: which === "investigation" ? [...(guarded as any[]), step("decide", "Apply the case's policy", () => decide(session))]
      : [step("carry_out", "Carry out the permitted action once", () => carryOut(session, options.provider, options.lookAgainMs ?? 400)), step("check_outcome", "Read the outcome back", () => checkOutcome(session, options.provider))],
    providers: [scripted],
  });
  const store = new PostgresWorkflowRunStore({ client: session.db as any, connect: session.connect as any, schema: "omega", createTable: false });
  // Omega continues an interrupted run from its checkpoint, resumes a waiting one, and starts afresh after a finished or failed one.
  const go = async (threadId: string) => {
    const latest = (await store.listByThread(threadId, { limit: 1 }))[0];
    const waiting = latest?.status === "waiting";
    if (waiting && !resume) return { status: "waiting" as const };
    return app.runWorkflow(which === "investigation" ? investigation : remedy, waiting ? resume! : { caseId: session.caseId }, { threadId, checkpointer: createWorkflowCheckpointer({ store, claimLeaseMs: options.leaseMs ?? 2_000 }) });
  };
  const thread = `${session.caseId}:${which}:${key}`;
  let run: { status: string };
  try { run = await go(afresh ? `${thread}:owner-${session.epoch}` : thread); } catch (error) {
    if ((error as Error).name !== "WorkflowThreadBusyError") throw error;
    // The worker we took over from is still alive on this machine, so Omega won't continue its run. The database already refuses
    // its writes. Every step can be repeated safely, so run this stage again from the shared record.
    run = await go(`${thread}:owner-${session.epoch}`);
  }
  if (raised) throw raised;
  if (run.status === "failed") throw new Error(`the ${which} workflow failed`);
  return run.status;
}

const read = async (session: Session) => (await session.db.query<Case>("SELECT * FROM complaints WHERE id = $1", [session.caseId])).rows[0]!;
const lookAgainLater = (session: Session, options: Options) => session.db.query("UPDATE complaints SET next_try_real = now() + make_interval(secs => $2) WHERE id = $1", [session.caseId, (options.pollMs ?? 5_000) / 1000]);

/** Does the next thing the case needs. Returns true if there may be more to do straight away. */
async function step(session: Session, options: Options): Promise<boolean> {
  if (await chaseBusiness(session)) return true;
  const c = await read(session);
  switch (c.status) {
    case "OPEN": case "REOPENED":
      await session.change(async (db, now) => {
        if (now.status !== c.status) return;
        await moveTo(db, c.id, "INVESTIGATING");
        if (c.status === "OPEN") await say(db, c.id, "customer", "started", "We have your complaint and we're checking the order and the courier's records. Your case is with CASEWARD.");
      });
      return true;
    case "INVESTIGATING":
      await runWorkflow(session, options, "investigation", await passOf(session.db, c.id));
      return true;
    case "NEEDS_INFO": return handleAnswer(session);
    case "AWAITING_APPROVAL": return handleApproval(session);
    case "HUMAN_REVIEW": {
      // An action may still be out there. Keep looking for it, but never send it again from here.
      const a = await currentAction(session.db, c.id);
      if (a && unsettled(a)) {
        if (a.status === "CONFIRMED") { if ((await checkOutcome(session, options.provider)).status === "settled") return true; }
        else if (await findOnly(session, options)) return true;
      }
      if (await handleDecision(session, options.provider)) return true;
      if (unsettled(a)) await lookAgainLater(session, options);
      return false;
    }
    case "ACTION_IN_PROGRESS": case "FOLLOWING_UP": {
      const a = await currentAction(session.db, c.id);
      if (!a) throw new Error("the case has no action to follow");
      let state = "started";
      if (a.status === "CONFIRMED") {
        const { late, over } = (await session.db.query("SELECT c.evidence_version > p.evidence_version AS late, EXISTS (SELECT 1 FROM commitments WHERE action_key = $2 AND due_demo <= demo_now()) AS over FROM complaints c, proposals p WHERE c.id = $1 AND p.id = $3", [c.id, a.action_key, a.proposal_id])).rows[0];
        if (late) await session.change((db) => say(db, c.id, "managers", `late-evidence:${c.evidence_version}`, "New evidence arrived after this action was sent. It can't be recalled. Please read it."));
        const found = await options.provider.find(a.provider_key).catch(() => undefined);
        if (found?.found?.status === "settled" || over) state = "ready";
        else { await lookAgainLater(session, options); return false; }
      }
      let result = await runWorkflow(session, options, "remedy", a.action_key, state === "ready" ? { outcome: "ready to check" } : undefined);
      // Omega says it is waiting for the provider, but our record says nothing was confirmed. The record decides: do the step again, which looks before sending.
      if (result === "waiting" && c.status === "ACTION_IN_PROGRESS" && (await read(session)).status === c.status) result = await runWorkflow(session, options, "remedy", a.action_key, undefined, true);
      if (result === "waiting" && (await read(session)).status === c.status && c.status === "ACTION_IN_PROGRESS") throw new Error("the action did not move forward");
      return true;
    }
    default: return handleCustomer(session);
  }
}

/** While a person holds the case: record the action if the provider has it, otherwise leave everything as it is. */
async function findOnly(session: Session, options: Options) {
  const a = await currentAction(session.db, session.caseId);
  const seen = await options.provider.find(a!.provider_key).catch(() => undefined);
  if (!seen?.found) return false;
  await carryOut(session, options.provider, 0);
  return true;
}

/** The same provider, with each request shown as its own stage, so a request that never ends is noticed. */
const watched = (p: Provider): Provider => ({
  scans: (order) => during("asking the courier", limits.courier, () => p.scans(order)),
  find: (key) => during("looking up an action", limits.provider * 1.5, () => p.find(key)),
  send: (request) => during("sending an action", limits.provider, () => p.send(request)),
});

export async function handleCase(pool: pg.Pool, caseId: string, given: Options): Promise<"busy" | "done" | "outdated" | "will retry"> {
  const options = { ...given, provider: watched(given.provider) };
  const session = await takeCase(pool, caseId, options.owner);
  if (!session) return "busy";
  // One deadline for the whole case, moved only by lasting progress. Going round in circles doesn't extend it.
  try { return await during("working on a case", options.workMs ?? limits.work, () => work(session, options), true); } finally { await session.release(); }
}

async function work(session: Session, options: Options): Promise<"done" | "outdated" | "will retry"> {
  for (let steps = 0, claims = 0; steps < 40; steps++) {
    if (options.stopping?.()) return "done"; // nothing is lost: the next worker reads the record
    try {
      const { failures, status } = await read(session);
      if (failures >= (options.maxFailures ?? 5) && canGoToPerson.includes(status)) await session.change(giveUp); // it keeps failing, or keeps breaking the worker
      else if (!(await step(session, options))) return "done";
    } catch (error) {
      const code = codeOf(error);
      if (code === refusal.outdatedWorker) return "outdated"; // someone else has the case now
      if (code === refusal.newEvidence) continue;              // the case changed underneath us: read it again
      // An earlier worker's claim on a waiting workflow is about to lapse: its renewals are now refused.
      if ((error as Error).name === "WorkflowRunClaimError" && claims++ < 40) { await new Promise((r) => setTimeout(r, 250)); steps--; continue; }
      return await recordFailure(session, options, error as Error);
    }
  }
  return "done";
}

const canGoToPerson = ["INVESTIGATING", "NEEDS_INFO", "AWAITING_APPROVAL", "ACTION_IN_PROGRESS", "FOLLOWING_UP"];
async function giveUp(db: Db, c: Case) {
  if (!canGoToPerson.includes(c.status)) return;
  await db.query("UPDATE actions SET status = 'CANCELLED' WHERE complaint_id = $1 AND status = 'INTENDED'", [c.id]); // never sent, so a person may decide afresh
  await toPerson(db, c, "CASEWARD tried several times and couldn't finish this step. If an action was in progress, its outcome may be unknown: check with the provider.", "We've hit a problem we couldn't get past on our own.");
}

/** The safety net: try again a few times, then hand the case to a person rather than leaving it stuck. */
async function recordFailure(session: Session, options: Options, error: Error): Promise<"outdated" | "will retry"> {
  try {
    await session.change(async (db, c) => {
      const failures = c.failures + 1;
      await note(db, c.id, "step_failed", { status: c.status, failures, reason: codeOf(error) ?? error.name });
      if (failures >= (options.maxFailures ?? 5) && canGoToPerson.includes(c.status)) return giveUp(db, c);
      await db.query("UPDATE complaints SET failures = $2, next_try_real = now() + make_interval(secs => $3) WHERE id = $1", [c.id, failures, spread(pick(options.retryMs ?? limits.retry, failures)) / 1000]);
    });
    return "will retry";
  } catch (second) {
    if (codeOf(second) === refusal.outdatedWorker) return "outdated";
    throw second;
  }
}
