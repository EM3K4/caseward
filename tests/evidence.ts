// Evidence for a reader, not only a pass or a fail: who held what and when, which processes really ran, and what the provider was asked. Test code only.
import { readdirSync, readFileSync } from "node:fs";

type Db = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** The database itself notes every change of lead, every change of a case's owner, and under whose ownership each worker wrote. Only for a test record. */
export const watchRecord = (db: Db) => db.query(`
  CREATE TABLE caseward.seen (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), kind text NOT NULL, cid text, epoch bigint, run bigint, until_real timestamptz, was_epoch bigint, was_run bigint, was_until timestamptz, note text);
  CREATE FUNCTION caseward.see_lead() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
    INSERT INTO seen (kind, epoch, until_real, was_epoch, was_until, note) VALUES ('lead', new.epoch, new.until_real, old.epoch, old.until_real, new.holder); RETURN NULL; END $$;
  CREATE TRIGGER see_lead AFTER UPDATE ON caseward.runtime_leader FOR EACH ROW EXECUTE FUNCTION caseward.see_lead();
  CREATE FUNCTION caseward.see_owner() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
    INSERT INTO seen (kind, cid, epoch, run, until_real, was_epoch, was_run, was_until) VALUES ('owner', new.id, new.owner_epoch, new.owner_run, new.owner_until, old.owner_epoch, old.owner_run, old.owner_until); RETURN NULL; END $$;
  CREATE TRIGGER see_owner AFTER UPDATE ON caseward.complaints FOR EACH ROW WHEN ((old.owner_epoch, old.owner_run, old.owner_until) IS DISTINCT FROM (new.owner_epoch, new.owner_run, new.owner_until)) EXECUTE FUNCTION caseward.see_owner();
  CREATE FUNCTION caseward.see_write() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
    INSERT INTO seen (kind, cid, epoch, run, was_epoch, note) SELECT 'write', c.id, c.owner_epoch, c.owner_run, nullif(split_part(coalesce(current_setting('caseward.fence', true), ''), ':', 1), '')::bigint, new.what FROM complaints c WHERE c.id = new.complaint_id; RETURN NULL; END $$;
  CREATE TRIGGER see_write AFTER INSERT ON caseward.complaint_events FOR EACH ROW WHEN (new.actor = 'worker') EXECUTE FUNCTION caseward.see_write();
  INSERT INTO caseward.seen (kind, epoch, until_real, was_epoch, note) SELECT 'lead', epoch, until_real, epoch - 1, holder FROM caseward.runtime_leader WHERE until_real > clock_timestamp();`);

type Period = { epoch: string; run?: string; from: number; to: number; how: string; holder?: string };
const clock = (t: number) => (t === Infinity ? "now" : new Date(t).toISOString().slice(11, 23)), ms = (t: unknown) => (t instanceof Date ? t.getTime() : t === -Infinity ? -Infinity : Number(t));
const overlap = (periods: Period[]) => periods.some((a, i) => periods.some((b, j) => j > i && a.epoch !== b.epoch && b.from < a.to));

/** Every period of lead and ownership, as lines to read. Throws if two periods of the same thing overlap, if a worker owned a case when its parent didn't lead, or if anything was written under an ownership that had passed on. */
export async function history(db: Db): Promise<string[]> {
  const lines: string[] = [], rows = (await db.query("SELECT * FROM caseward.seen ORDER BY id")).rows, runs = new Map((await db.query("SELECT id, leader_epoch FROM caseward.worker_runs")).rows.map((r) => [r.id, r.leader_epoch]));
  const leads: Period[] = [];
  for (const r of rows.filter((x) => x.kind === "lead")) {
    const last = leads.at(-1);
    if (r.epoch !== r.was_epoch) leads.push({ epoch: r.epoch, from: ms(r.at), to: ms(r.until_real), how: "lead ran out", holder: r.note });
    else if (last && ms(r.until_real) === -Infinity) { last.to = ms(r.at); last.how = "handed over"; } else if (last) last.to = ms(r.until_real);
  }
  for (const l of leads) lines.push(`lead ${l.epoch}: ${clock(l.from)} to ${clock(l.to)} (${l.to > Date.now() ? "still leading, this is its next deadline" : l.how}), ${l.holder}`);
  if (overlap(leads)) throw new Error(`two parents led at once\n${lines.join("\n")}`);
  const cases = [...new Set(rows.filter((x) => x.kind === "owner").map((x) => x.cid as string))]; let writes = 0;
  for (const cid of cases) {
    const order = (await db.query("SELECT order_id FROM caseward.complaints WHERE id = $1", [cid])).rows[0].order_id, periods: Period[] = [];
    for (const r of rows.filter((x) => x.kind === "owner" && x.cid === cid)) {
      const last = periods.at(-1), held = last && last.to === Infinity, at = ms(r.at);
      if (held && (r.epoch !== r.was_epoch || r.until_real === null)) { last.to = Math.min(at, r.was_until === null ? at : ms(r.was_until)); last.how = r.until_real === null ? "finished its turn" : ms(r.until_real) === -Infinity ? "shut out" : ms(r.was_until) <= at ? "claim ran out" : "its connection had gone"; }
      if (r.epoch !== r.was_epoch && r.until_real !== null && ms(r.until_real) !== -Infinity) periods.push({ epoch: r.epoch, run: r.run, from: at, to: Infinity, how: "still held" });
    }
    if (overlap(periods)) throw new Error(`two owners at once for ${order}`);
    for (const p of periods) if (p.run && !leads.some((l) => String(l.epoch) === String(runs.get(p.run!)) && p.from >= l.from && p.from < l.to)) throw new Error(`${order}: worker ${p.run} took the case when its parent didn't lead`);
    // Turns in a row by the same worker read as one line
    const turns: (Period & { n: number })[] = []; for (const p of periods) { const last = turns.at(-1); if (last && last.run === p.run && last.how === "finished its turn") Object.assign(last, { to: p.to, how: p.how, n: last.n + 1 }); else turns.push({ ...p, n: 1 }); }
    for (const t of turns) lines.push(`${order}: owned by worker ${t.run ?? "?"} of lead ${t.run ? runs.get(t.run) : "none"}, ${clock(t.from)} to ${clock(t.to)}, ${t.n} turn(s), ${t.how}`);
    const wrote = rows.filter((x) => x.kind === "write" && x.cid === cid && x.was_epoch !== null); writes += wrote.length;
    const late = wrote.filter((x) => x.was_epoch !== x.epoch); if (late.length) throw new Error(`${order}: written under an ownership that had passed on: ${late.map((x) => x.note)}`);
  }
  lines.push(`periods of lead: ${leads.length}, overlapping: 0. Cases: ${cases.length}, ever with two owners: 0. Worker writes: ${writes}, all by the owner at that moment`);
  return lines;
}

/** Watches the processes themselves, not what the record says about them. Linux only. */
export function watchWorkers(everyMs = 250) {
  const seen = new Map<number, { token: string; from: number; last: number; frozen: boolean }>(); let most = 0, looks = 0, widest = 0, before = Date.now();
  const look = () => {
    const now = Date.now(); let here = 0; looks++; widest = Math.max(widest, now - before); before = now;
    let pids: string[] = []; try { pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d)); } catch { return; }
    for (const pid of pids) try {
      const line = readFileSync(`/proc/${pid}/cmdline`, "utf8"); if (!line.includes("case/worker.ts")) continue;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), state = stat.slice(stat.lastIndexOf(")") + 2)[0]!; if ("ZX".includes(state)) continue;
      here++; const s = seen.get(Number(pid)) ?? { token: /--worker-token=([^\0]+)/.exec(line)?.[1] ?? "", from: now, last: now, frozen: false }; s.last = now; s.frozen ||= state === "T"; seen.set(Number(pid), s);
    } catch { /* it ended while we looked */ }
    most = Math.max(most, here);
  };
  const timer = setInterval(look, everyMs); timer.unref();
  return { stop: () => clearInterval(timer), most: () => most, lines: async (db: Db) => {
    const runs = (await db.query("SELECT id, token FROM caseward.worker_runs")).rows, name = (token: string) => runs.find((r) => r.token === token)?.id ?? "?";
    return [...[...seen].map(([pid, s]) => `process ${pid}: worker ${name(s.token)}, seen ${clock(s.from)} to ${clock(s.last)}${s.frozen ? ", frozen for a while" : ""}`), `most worker processes alive at once in this container: ${most} (${looks} looks, never more than ${widest} ms apart)`];
  } };
}

/** The platform's own peak counts cached files, which the system drops when memory is needed. So this follows the part that can't be dropped, and says whether anything was ever ended for lack of memory. */
export function watchMemory(everyMs = 500, at = "/sys/fs/cgroup/") {
  const number = (text: string, name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(text)?.[1] ?? NaN), mb = (n: number) => Math.round(n / 1048576); let most = 0, part = 0, who = "";
  /** The programs in use at that moment, biggest first. Shared pages are counted in each, so these add up to more than the total. */
  const programs = () => { const found: [number, string][] = []; for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) try { const size = Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * 4096, words = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); const name = words.findLast((a) => /\.(ts|mjs)$/.test(a))?.split("/").at(-1); if (name) found.push([size, name]); } catch { /* it has just ended */ } return found.sort((a, b) => b[0] - a[0]).slice(0, 6).map(([n, name]) => `${name} ${mb(n)}`).join(", "); };
  const look = () => { try { const stat = readFileSync(`${at}memory.stat`, "utf8"); const now = Number(readFileSync(`${at}memory.current`, "utf8")) - number(stat, "inactive_file") - number(stat, "active_file"); most = Math.max(most, now); if (now > part + 4e6) { part = now; who = programs(); } } catch { /* not measurable here */ } };
  const timer = setInterval(look, everyMs); timer.unref(); look();
  /** With "part": the peak since the last time it was asked that way. */
  return (onlyPart = false) => { look(); if (onlyPart) { const text = `${mb(part)} MB at most in this part (${who})`; part = 0; return text; } try {
    const limit = Number(readFileSync(`${at}memory.max`, "utf8")); if (!(mb(limit) <= 1024)) return "not measurable here"; const events = readFileSync(`${at}memory.events`, "utf8");
    return `in use, without cached files: ${mb(most)} of ${mb(limit)} MB at most; with cached files: ${mb(Number(readFileSync(`${at}memory.peak`, "utf8")))} MB at most; ended for lack of memory: ${number(events, "oom_kill")} process(es)`;
  } catch { return "not measurable here"; } };
}
