// What the worker is doing right now, and by when it should have moved on. A hung step still lets heartbeats out, so this is tracked apart.
type Stage = { name: string; limitMs: number; until: number; renewable: boolean };
const active: Stage[] = [];
let tell: (stage: string, leftMs: number | null, progress: boolean) => void = () => {};
let progressed: number | undefined;

const report = (progress = false) => {
  const inner = active.at(-1), until = Math.min(...active.map((s) => s.until));
  tell(inner?.name ?? "waiting for work", inner ? Math.max(until - performance.now(), 0) : null, progress);
};
export const onStage = (hook: typeof tell) => { tell = hook; };
/** Past its deadline: this worker should no longer keep its case. */
export const overdue = () => active.some((s) => s.until <= performance.now());
export const stageName = () => active.at(-1)?.name ?? "waiting for work";
export const progressAge = () => (progressed === undefined ? null : Math.round(performance.now() - progressed));

/** Something lasting happened on a case. The step gets its full time again. A single request never does. */
export const progress = () => { progressed = performance.now(); for (const s of active) if (s.renewable) s.until = progressed + s.limitMs; report(true); };

export async function during<T>(name: string, limitMs: number, work: () => Promise<T>, renewable = false): Promise<T> {
  const stage: Stage = { name, limitMs, until: performance.now() + limitMs, renewable };
  active.push(stage); report();
  try { return await work(); } finally { active.splice(active.indexOf(stage), 1); report(); }
}
