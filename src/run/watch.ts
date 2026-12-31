// Decides whether a worker is still doing its job, from what it reports. Heartbeat and progress are judged separately.
import type { Limits } from "./limits.ts";

/** What a worker may tell its parent. Nothing here can ask for an action: the parent only watches. */
export type Report = { run: string; what: "heartbeat" } | { run: string; what: "stage"; stage: string; leftMs: number | null; progress: boolean };
export type Verdict = "TOO SLOW TO START" | "UNRESPONSIVE" | "STALLED";

export class Watch {
  stage = "starting"; firstHeartbeat?: number; heartbeat?: number; progress?: number;
  private deadline: number | null = null;
  private readonly run: string; private readonly limits: Limits; private readonly started: number;
  constructor(run: string, limits: Limits, started: number) { this.run = run; this.limits = limits; this.started = started; }

  hear(message: unknown, now: number) {
    const m = message as Partial<Extract<Report, { what: "stage" }>> | null;
    if (typeof m !== "object" || m?.run !== this.run) return;
    if ((m.what as string) === "heartbeat") {
      this.heartbeat = now;
      // Starting is over, for good. It wasn't progress, so the worker must now report a stage within the ordinary limit.
      if (this.firstHeartbeat === undefined) { this.firstHeartbeat = now; this.stage = "started"; this.deadline = now + this.limits.work; }
      return;
    }
    if (m.what !== "stage" || this.firstHeartbeat === undefined || typeof m.stage !== "string") return; // nothing said while starting buys more time
    this.stage = m.stage.slice(0, 60);
    // Even an idle worker looks for work every second or so, so "nothing to do" has a deadline too. No report can ask for more than the limit.
    this.deadline = now + (m.leftMs === null ? this.limits.work : Math.min(Math.max(Number(m.leftMs) || 0, 0), this.limits.work));
    if (m.progress === true) this.progress = now;
  }

  judge(now: number): Verdict | undefined {
    if (this.heartbeat === undefined) return now - this.started >= this.limits.startup ? "TOO SLOW TO START" : undefined;
    if (now - this.heartbeat >= this.limits.silence) return "UNRESPONSIVE";
    if (this.deadline !== null && now >= this.deadline) return "STALLED";
  }
}
