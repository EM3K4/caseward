// The parent's side of supervision. It leads, starts one worker, watches it, and replaces it only after that exact process has ended.
// It never loads Omega and never works on a case: what to do next is always read from the shared record by the worker.
// While it leads, it also runs the dispatcher, the only part that can send a refund.
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { codeOf, openPool, refusal } from "../db/connect.ts";
import { createDispatcher, dispatchPool, type DispatchSetup } from "../dispatch/dispatcher.ts";
import { programVersion } from "../db/upgrades.ts";
import { living, thisHost, tokenArgument } from "./leftovers.ts";
import { pick, spread, withLimits, type Limits } from "./limits.ts";
import { Watch } from "./watch.ts";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** The worker may read its own code and nothing else: no other file, no writing, no starting programs or threads. A second line of defence, not a sandbox. */
export const workerFlags = ["--no-warnings", "--optimize-for-size", "--permission", ...["../../src/", "../../package.json", "../../node_modules/"].map((p) => `--allow-fs-read=${path(p)}`)];

export type State = "STANDBY" | "RECOVERING" | "STARTING" | "ACTIVE" | "STALLED" | "UNRESPONSIVE" | "WAITING_TO_RESTART" | "WRONG_VERSION" | "STOPPED";
/** workerEnv is everything the worker receives. Nothing is passed on from this process by itself. */
export type Setup = { supervisorUrl: string; dispatch: DispatchSetup; workerEnv: Record<string, string>; limits?: Partial<Limits>; flags?: string[]; log?: (line: string) => void; output?: (text: string) => void; findLeftovers?: typeof living };

const now = () => performance.now();

export function supervise({ supervisorUrl, dispatch, workerEnv, limits: changes, flags = workerFlags, output, findLeftovers = living, log = (line) => console.log(`supervisor: ${line}`) }: Setup) {
  const limits = withLimits(changes), pool = openPool(supervisorUrl, "caseward-supervisor", 2, limits.database), dispatching = dispatchPool(dispatch.dispatcherUrl, limits);
  const ask = async (sql: string, ...values: unknown[]) => (await pool.query(`SELECT * FROM caseward.${sql} AS answer`, values)).rows[0];
  const reason = (error: unknown) => codeOf(error) ?? (error as { code?: string }).code ?? (error as Error).name; // never the message: it could hold a login

  let state: State = "STANDBY", stopping = false, restarts = 0;
  let lead: { epoch: string; renewed: number; lost: boolean } | undefined;
  type Child = { process: ChildProcess; exited: Promise<string>; gone: boolean; watch: Watch };
  let child: Child | undefined;
  let dispatcher: { tools: ReturnType<typeof createDispatcher>; ended: Promise<void> } | undefined;
  const endDispatcher = async () => { dispatcher?.tools.stop(stopping); await dispatcher?.ended; dispatcher = undefined; };
  const wakers = new Set<() => void>();
  const wake = () => { for (const w of wakers) w(); };
  /** Waits, but not past a request to stop or the loss of the lead. */
  const pause = (ms: number) => new Promise<void>((done) => { const end = () => { clearTimeout(timer); wakers.delete(end); done(); }; const timer = setTimeout(end, ms); wakers.add(end); });
  // Give up the lead early enough that the worker has ended before anyone else can take it.
  const leading = () => !stopping && lead !== undefined && !lead.lost && now() - lead.renewed < limits.lease - limits.grace;

  /** Asks the worker to stop, then forces it. Ends only when that process has ended. */
  async function endChild() {
    const c = child; if (!c || c.gone) return;
    c.process.kill("SIGTERM");
    const force = setTimeout(() => c.process.kill("SIGKILL"), limits.grace);
    try { await c.exited; } finally { clearTimeout(force); }
  }

  async function keepLeading() {
    for (let next = limits.renew; lead && !lead.lost && !stopping;) {
      await pause(next);
      if (!lead || stopping) return;
      const asked = now();
      try {
        if ((await ask("keep_lead($1, $2, $3)", lead.epoch, programVersion, limits.lease)).answer) { lead.renewed = asked; next = limits.renew; } else { log("another parent has taken the lead"); lead.lost = true; }
      } catch (error) {
        if (codeOf(error) === refusal.wrongVersion || codeOf(error) === refusal.outdatedWorker) lead.lost = true;
        else { log(`the database didn't answer (${reason(error)})`); next = limits.check; }
      }
      if (!leading()) return wake();
    }
  }

  /** Any worker left behind on this machine must have ended before a new one starts. One on another machine can't be checked: the database shuts it out. */
  async function endLeftovers() {
    const { rows } = await pool.query("SELECT token FROM caseward.worker_runs ORDER BY id DESC LIMIT 50");
    const tokens = rows.map((r) => r.token as string);
    for (let told = false; leading(); await pause(limits.check / 4)) {
      const left = await findLeftovers(tokens);
      if (!left.length) return;
      if (!told) { told = true; log(`ending ${left.length} worker(s) left behind by an earlier parent`); }
      for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch { /* it has just ended */ }
    }
  }

  /** Starts one worker and stays with it until it has ended. Returns why it ended. */
  async function oneWorker(run: string, token: string) {
    state = "STARTING";
    const started = now(), watch = new Watch(run, limits, started);
    const program = fork(path("../case/worker.ts"), [tokenArgument(token)], { execArgv: flags, silent: output !== undefined, env: { ...workerEnv, WORKER_RUN: run, ...(changes ? { WORKER_LIMITS: JSON.stringify(changes) } : {}) } });
    if (output) for (const stream of [program.stdout, program.stderr]) stream!.on("data", (d) => output(String(d)));
    const c: Child = child = { process: program, watch, gone: false, exited: new Promise<string>((done) => {
      const end = (why: string) => { c.gone = true; done(why); wake(); };
      program.once("exit", (code, signal) => end(signal ? `ended by ${signal}` : `ended with code ${code}`));
      program.on("error", (error) => { if (program.pid === undefined) end(`could not start (${reason(error)})`); });
    }) };
    program.on("message", (m) => { watch.hear(m, now()); if (state === "STARTING" && watch.firstHeartbeat !== undefined) { state = "ACTIVE"; log(`worker ${run} is working after ${Math.round(watch.firstHeartbeat - started)} ms`); } });

    let verdict: string | undefined;
    for (let checked = now(); !c.gone && leading();) {
      await pause(limits.check);
      // If this process itself was held up, messages may be waiting unread. Read them before judging anyone.
      const late = now() - checked > limits.check * 3; checked = now();
      if (late) { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setImmediate(r)); }
      verdict = c.gone ? undefined : watch.judge(now());
      if (!verdict) continue;
      if (verdict !== "TOO SLOW TO START") { state = verdict as State; void ask("mark_run($1, $2, $3)", lead!.epoch, run, verdict).catch(() => {}); }
      log(`worker ${run}: ${verdict} at "${watch.stage}"`);
      break;
    }
    await endChild();
    const how = await c.exited;
    return { why: verdict ? `${verdict} at "${watch.stage}", ${how}` : how, ranWell: watch.firstHeartbeat !== undefined && now() - watch.firstHeartbeat >= limits.healthy };
  }

  async function whileLeading(epoch: string) {
    state = "RECOVERING";
    await endLeftovers();
    if (!leading()) return;
    const found = await ask("recover($1)", epoch);
    log(`leading (${epoch}). Found ${found.workers_shut_out} earlier worker(s), ${found.cases_freed} case(s) they held, ${found.cases_unfinished} unfinished case(s), ${found.actions_unsettled} unsettled action(s)`);
    // First settle what an earlier dispatcher may have left open. Only then may anything else be sent, or any case go on.
    const tools = createDispatcher({ pool: dispatching, epoch, provider: dispatch.provider, payments: dispatch.payments, limits, leading, log: (line) => log(`dispatcher: ${line}`) });
    for (let done = false; !done && leading();) try { await tools.begin(); done = true; } catch (error) { if (codeOf(error) === refusal.outdatedWorker || codeOf(error) === refusal.notAllowed) throw error; await pause(limits.check); }
    if (!leading()) return;
    dispatcher = { tools, ended: tools.run() };
    for (let bad = 0; leading();) {
      const token = randomUUID();
      const run = (await ask("begin_run($1, $2, $3)", epoch, thisHost(), token)).answer as string;
      const { why, ranWell } = await oneWorker(run, token);
      // It has ended. Record that, and free its case, before anything else starts. A second attempt is harmless.
      for (let saved = false; !saved && lead && !lead.lost;) {
        try { await ask("end_run($1, $2, $3, $4)", epoch, run, why.slice(0, 200), limits.retry.map((ms) => Math.round(spread(ms)))); saved = true; } catch (error) {
          if (codeOf(error) === refusal.outdatedWorker || !leading()) break;
          await pause(limits.check);
        }
      }
      if (!leading()) return;
      bad = ranWell ? 1 : bad + 1; restarts++;
      const wait = spread(pick(limits.restart, bad));
      state = "WAITING_TO_RESTART"; log(`worker ${run} ${why}. Replacing it in ${Math.round(wait)} ms`);
      await pause(wait);
    }
  }

  const finished = (async () => {
    while (!stopping) {
      const asked = now(); let renewing: Promise<void> | undefined;
      try {
        const epoch = (await ask("lead($1, $2, $3)", thisHost(), programVersion, limits.lease)).answer as string | null;
        if (epoch === null) { state = "STANDBY"; await pause(limits.standby); continue; }
        lead = { epoch, renewed: asked, lost: false }; renewing = keepLeading();
        await whileLeading(epoch);
      } catch (error) {
        const wrong = codeOf(error) === refusal.wrongVersion;
        if (wrong && state !== "WRONG_VERSION") log(`this program is made for database version ${programVersion}, and the database is at another. Not starting any work`);
        if (!wrong) log(`could not go on (${reason(error)})`);
        state = wrong ? "WRONG_VERSION" : "STANDBY";
      }
      await Promise.all([endChild(), endDispatcher()]); // whatever went wrong, never leave either running without a leader
      const held = lead; lead = undefined; wake(); await renewing;
      if (held && !held.lost) await ask("leave_lead($1)", held.epoch).catch(() => {});
      if (state !== "WRONG_VERSION") state = "STANDBY";
      if (!stopping) await pause(limits.standby);
    }
    await Promise.all([pool.end().catch(() => {}), dispatching.end().catch(() => {})]);
    state = "STOPPED";
  })();

  const kill = () => { if (child && !child.gone) child.process.kill("SIGKILL"); };
  process.on("exit", kill); // if this program ends in any way it can react to, the worker ends with it

  return {
    /** For people and the health page. Holds nothing about any complaint. */
    status: () => {
      const w = child && !child.gone ? child.watch : undefined, ago = (t?: number) => (t === undefined ? null : Math.round((now() - t) / 1000));
      return { state, restarts, worker: w ? { stage: w.stage, heartbeatSecondsAgo: ago(w.heartbeat), progressSecondsAgo: ago(w.progress) } : null, dispatcher: dispatcher ? { lookedSecondsAgo: dispatcher.tools.lookedSecondsAgo() } : null };
    },
    workerPid: () => (child && !child.gone ? child.process.pid : undefined),
    epoch: () => lead?.epoch,
    stop: async () => { stopping = true; dispatcher?.tools.stop(true); wake(); await finished; process.off("exit", kill); },
  };
}
