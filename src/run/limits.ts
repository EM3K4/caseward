// Every time limit used in supervision, in milliseconds. Times come from the engineering contract unless a line says otherwise.
export const limits = {
  startup: 120_000,       // from process start to the first heartbeat, once. Our addition: loading Omega takes 42 s on Render's free plan
  heartbeat: 10_000,      // how often the worker says it is responsive
  silence: 30_000,        // no heartbeat for this long: unresponsive
  lease: 30_000,          // how long leading, or owning a case, lasts without renewal
  renew: 10_000,          // how often both are renewed
  database: 10_000,       // one database operation
  work: 120_000,          // one step of a case, without meaningful progress
  queue: 15_000,          // reading the list of cases: a database operation (10 s) plus 5 s for that limit to act first
  courier: 20_000,        // a courier request (15 s) plus 5 s
  send: 5_000,            // one request to the payment provider, from connecting to its full answer. Provider-specific; ours is simulated
  permit: 5_000,          // after permission is saved, how long the dispatcher may still begin sending. Our choice
  dispatch: 1_000,        // how often the dispatcher looks for work. Our choice
  settling: 5_000,        // how often it asks about an accepted action that isn't complete yet. Our choice
  grace: 5_000,           // between asking a worker to stop and forcing it
  check: 1_000,           // how often the parent checks on the worker. Our choice
  standby: 5_000,         // how often a parent that isn't leading tries to. Our choice
  retry: [5_000, 15_000, 30_000, 60_000],                          // a failed step on a case, plus a little randomness
  restart: [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000],   // before replacing a worker that failed several times running. Our choice
  healthy: 60_000,        // a worker that ran this long after starting resets that count. Our choice
};
export type Limits = typeof limits;

export const withLimits = (changes?: string | Partial<Limits>): Limits => ({ ...limits, ...(typeof changes === "string" ? JSON.parse(changes) as Partial<Limits> : changes) });
export const pick = (list: number[], nth: number) => list[Math.min(Math.max(nth, 1), list.length) - 1]!;
export const spread = (ms: number) => ms * (1 + Math.random() * 0.2);
