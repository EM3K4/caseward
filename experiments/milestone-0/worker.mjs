// Same worker as experiments/recovery, so its kill points and refund protocol are the ones already tested.
// One worker process handling one case, then exiting.  node worker.mjs <caseId> [eventJson]
// KILL_AT=<point> makes this process SIGKILL itself at that exact point. MODE=verify (proposed) | blind (control).
import { writeSync } from "node:fs";
import pg from "pg";
import { PostgresWorkflowRunStore, agentStep, createOmega, createProviderFromModel, createWorkflowCheckpointer, defineWorkflow, inputStep, outputStep, tool, toolStep, waitStep } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";

const [caseId, eventJson] = process.argv.slice(2);
const { KILL_AT, MODE = "verify", PROVIDER, DATABASE_URL, REAL_MODEL, PAUSE = "0" } = process.env;
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every named point is printed synchronously, so the runner knows exactly how far a killed process got.
const point = async (name) => { writeSync(1, `@${name}\n`); if (KILL_AT === name) process.kill(process.pid, "SIGKILL"); await sleep(Number(PAUSE)); };
const http = async (method, path, body) => { const r = await fetch(PROVIDER + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`provider ${r.status}`); return r.json(); };
const audit = (what, detail = {}) => pool.query("INSERT INTO case_events(case_id, what, detail) VALUES($1,$2,$3)", [caseId, what, detail]);

// ---- The action protocol. The provider is a separate process we cannot share a transaction with. ----
async function refundOnce(orderId) {
  const key = `${caseId}:refund:${orderId}`;
  if (MODE === "blind") { const r = await http("POST", "/refunds", { key, orderId }); await point("after-provider-reply"); return { status: "CONFIRMED", ref: r.ref }; }
  await point("before-intent");
  await pool.query("INSERT INTO case_actions(action_key, case_id, kind, target) VALUES($1,$2,'refund',$3) ON CONFLICT DO NOTHING", [key, caseId, orderId]);
  await point("after-intent");
  const { rows: [a] } = await pool.query("SELECT * FROM case_actions WHERE action_key=$1", [key]);
  if (a.status === "CONFIRMED") return { status: a.status, ref: a.provider_ref };
  const confirm = async (ref, how) => { await pool.query("UPDATE case_actions SET status='CONFIRMED', provider_ref=$2, updated_at=now() WHERE action_key=$1", [key, ref]); await audit("refund_confirmed", { ref, how }); return { status: "CONFIRMED", ref }; };
  if (a.status !== "INTENDED") {
    // An earlier process may have reached the provider. Look BEFORE sending anything again.
    let found; try { found = await http("GET", `/refunds?key=${encodeURIComponent(key)}`); if (!found.ref) { await sleep(400); found = await http("GET", `/refunds?key=${encodeURIComponent(key)}`); } }
    catch { await pool.query("UPDATE case_actions SET status='UNKNOWN', updated_at=now() WHERE action_key=$1", [key]); await audit("refund_outcome_unknown"); return { status: "UNKNOWN" }; }
    await point("after-lookup");
    if (found.ref) return confirm(found.ref, "found on recovery, not re-sent");
  }
  await pool.query("UPDATE case_actions SET status='SENDING', attempts=attempts+1, updated_at=now() WHERE action_key=$1", [key]);
  await point("after-sending-mark");
  const r = await http("POST", "/refunds", { key, orderId });       // "provider-committed" kill happens in here, from outside
  await point("after-provider-reply");
  const done = await confirm(r.ref, "provider reply"); await point("after-result-recorded"); return done;
}

const ids = { caseId: "string", orderId: "string" };
const tools = [
  tool({ name: "get_order", description: "Fetch the order record", inputSchema: ids, annotations: { readOnly: true }, execute: async ({ orderId }) => { await point("during-investigation"); return { orderId, shipTo: "Flat 4B, Rose Court, 560034", amount: "INR 1499" }; } }),
  tool({ name: "get_scans", description: "Fetch courier scans", inputSchema: ids, annotations: { readOnly: true }, execute: async () => { await point("scans-read"); return { status: "DELIVERED", note: "left with guard, Rose Garden, 560043", photo: false }; } }),
  tool({ name: "refund", description: "Issue the policy-approved refund", inputSchema: ids, execute: async ({ orderId }) => refundOnce(orderId) }),
  tool({ name: "verify", description: "Read the refund back from the provider", inputSchema: ids, annotations: { readOnly: true }, execute: async ({ orderId }) => { await point("during-verification"); const key = `${caseId}:refund:${orderId}`; const f = await http("GET", `/refunds?key=${encodeURIComponent(key)}`); if (f.ref) await pool.query("UPDATE case_actions SET status='CONFIRMED', provider_ref=$2 WHERE action_key=$1 AND status='UNKNOWN'", [key, f.ref]); const settled = f.status === "settled"; await audit(settled ? "settlement_verified" : "settlement_not_verified", { ref: f.ref }); return { settled }; } }),
];
const scripted = functionModel({ id: "scripted", respond: async (q) => { const n = q.messages.filter((m) => m.role === "tool").length; const args = JSON.parse(q.messages.findLast((m) => m.role === "user").content); return n < 2 ? { toolCalls: [{ id: `c${n}`, name: ["get_order", "get_scans"][n], arguments: args }] } : { content: "Delivered to a different address." }; } });
const model = REAL_MODEL || "scripted", args = { caseId: "{{input.caseId}}", orderId: "{{input.orderId}}" };
const flow = defineWorkflow({ id: "recovery-experiment", name: "Recovery experiment", steps: [
  inputStep(),
  agentStep("investigate", { id: "investigator", name: "Investigator", model, tools: ["get_order", "get_scans"], instructions: "Call get_order, then get_scans, with the ids given. Then say in one sentence whether the scan address matches the order address." }, { inline: true, input: '{"caseId":"{{input.caseId}}","orderId":"{{input.orderId}}"}' }),
  toolStep("refund", "refund", { arguments: args }),
  waitStep("settlement", { resumeKey: "settlement", reason: "Waiting for the refund to settle" }),
  toolStep("verify", "verify", { arguments: args }),
  outputStep("final", { input: { settled: "{{nodes.verify.content.settled}}" } }),
] }).workflow;

// ---- The driver: one owner per case, look at the stored state first, then start / deliver / continue / do nothing. ----
const lock = await pool.connect();
const end = async (x) => { writeSync(1, JSON.stringify(x) + "\n"); lock.release(true); await pool.end(); process.exit(0); };
for (const t = Date.now(); !(await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) ok", [caseId])).rows[0].ok; await sleep(100)) if (Date.now() - t > 8000) await end({ status: "busy" });
const store = new PostgresWorkflowRunStore({ client: pool, connect: () => pool.connect() });
const app = createOmega({ tools, providers: [REAL_MODEL ? createProviderFromModel(REAL_MODEL) : scripted] });
for (const t = Date.now(); ;) {
  try {
    const cur = (await store.listByThread(caseId, { limit: 1 }))[0];
    const interrupted = cur?.metadata?.workflowCheckpointRunning !== undefined; // Omega lists an interrupted run as "failed"
    if (cur && !interrupted && ["succeeded", "failed", "cancelled"].includes(cur.status)) await end({ status: cur.status, output: cur.output });
    const waiting = cur?.status === "waiting"; if (waiting && !eventJson) await end({ status: "waiting" });
    const r = await app.runWorkflow(flow, waiting ? JSON.parse(eventJson) : { caseId, orderId: `ORDER-${caseId}` }, { threadId: caseId, checkpointer: createWorkflowCheckpointer({ store, claimLeaseMs: 2000 }) });
    if (r.status === "waiting" && eventJson && !waiting) continue; await end({ status: r.status, output: r.output });
  } catch (e) { if (e.name !== "WorkflowRunClaimError" || Date.now() - t > 20000) await end({ status: "threw", error: `${e.name}: ${e.message}` }); await sleep(250); }
}
