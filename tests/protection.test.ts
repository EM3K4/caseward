// The worker must not be able to rob its parent. Each protection is tried on and off, so a test that proves nothing would be noticed.
// These flags are a second line of defence against mistakes and bad input. They are not a sandbox, and not proof against a hostile program.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { freePort } from "../src/db/local.ts";
import { living } from "../src/run/leftovers.ts";
import { workerFlags } from "../src/run/supervisor.ts";
import { alive, parallel, quick, startProgram, steps, until, world } from "./helpers.ts";

const onlyLinux = process.platform === "linux" ? false : "looks inside processes the way Linux allows";
describe("the worker attacks its parent", { concurrency: parallel, skip: onlyLinux }, () => {
  for (const worker of [false, true]) for (const parent of [false, true]) test(`worker's protection ${worker ? "ON" : "off"}, parent's protection ${parent ? "ON" : "off"}`, async (t) => {
    const w = await world(), { isAt } = steps(() => w), port = await freePort(), file = join(tmpdir(), `caseward-attack-${port}`); let output = "";
    const p = fork(fileURLToPath(new URL("fixtures/parent.ts", import.meta.url)), { silent: true, execArgv: ["--no-warnings", `--inspect-port=127.0.0.1:${port}`, ...(parent ? ["--disable-sigusr1"] : [])],
      env: { PATH: process.env.PATH, PROVIDER_CREDENTIAL: "SYNTHETIC-SECRET", SUPERVISOR_URL: w.supervisorUrl, DISPATCHER_URL: w.dispatcherUrl, WORKER_URL: w.workerUrl, PROVIDER_URL: w.provider.url, LIMITS: JSON.stringify(quick), ATTACK_PORT: String(port), ATTACK_FILE: file, ...(worker ? { PROTECT_WORKER: "1" } : {}) } });
    for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { output += d; });
    try {
      const before = await w.newCase(); await until("the worker to do real work", isAt(before.id, "AWAITING_APPROVAL"));
      const [pid] = await living([(await w.one("SELECT token FROM worker_runs ORDER BY id DESC LIMIT 1")).token]); process.kill(pid!, "SIGUSR2");
      await until(`the attack to end; so far:\n${output}`, () => /^ATTACK .*}$/m.test(output)); const { result, sees } = JSON.parse(/^ATTACK (.*)$/m.exec(output)![1]!); t.diagnostic(JSON.stringify(result));
      const { memory, debugger: debug, ...others } = result, blocked = "ERR_ACCESS_DENIED";
      assert.deepEqual(others, worker ? { environment: blocked, program: blocked, thread: blocked, file: blocked } : { environment: "succeeded", program: "succeeded", thread: "succeeded", file: "succeeded" });
      if (worker) assert.equal(memory, blocked); else if (memory !== "succeeded") t.diagnostic(`this computer already stops one program reading another's memory (${memory}), so that part proves nothing here`);
      if (parent) assert.notEqual(debug, "succeeded"); else assert.equal(debug, "succeeded");
      assert.deepEqual(sees, ["DATABASE_URL", "PATH", "COURIER_URL", "WORKER_LIMITS", "WORKER_POLL_MS", "WORKER_RUN"].concat(sees.filter((n: string) => n.startsWith("NODE_CHANNEL"))).sort(), "it receives exactly what it was given");
      assert.equal(alive(p.pid!), true); const after = await w.newCase(); await until("work to go on afterwards", isAt(after.id, "AWAITING_APPROVAL"));
    } finally { p.kill("SIGKILL"); rmSync(file, { force: true }); await w.close(); }
  });
});

test("the real program has both protections on, passes on no secrets, and won't start without its own", { skip: onlyLinux }, async () => {
  assert.match(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.start, /--disable-sigusr1/); assert.ok(workerFlags.includes("--permission")); assert.ok(!workerFlags.some((f) => /allow-(fs-write|child|worker|addons)/.test(f)));
  const w = await world(), p = startProgram(w); try {
    await p.active(); const [pid] = await living([(await w.one("SELECT token FROM worker_runs")).token]), read = (f: string) => readFileSync(`/proc/${pid}/${f}`, "utf8").split("\0");
    assert.ok(read("cmdline").includes("--permission")); const env = read("environ").filter(Boolean); assert.ok(!env.some((l) => l.includes("SYNTHETIC-SECRET"))); assert.ok(!env.some((l) => l.includes(w.provider.token)), "not the payment provider's token"); assert.ok(!env.some((l) => /^PROVIDER_/.test(l)));
    // Through Supabase's pooler a login is written "role.project", so compare with the real login names
    const has = (url: string) => env.some((l) => l.includes(`//${new URL(url).username}:`)); for (const url of [w.adminUrl, w.supervisorUrl, w.dispatcherUrl]) assert.equal(has(url), false, "only the worker's own login"); assert.equal(has(w.workerUrl), true, "the worker's own login");
    const without = startProgram(w, { flags: ["--no-warnings"] }); assert.equal(await without.exited, "1"); assert.match(without.output(), /npm start/);
  } finally { p.child.kill("SIGTERM"); await p.exited; await w.close(); }
});
