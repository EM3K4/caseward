// The REAL old program (commit cf32168, database version 1), running in the middle of a refund when the upgrade arrives.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { prepareDatabase } from "../src/db/setup.ts";
import { moment, startSupervisor, steps, until } from "./helpers.ts";
import { versionOne } from "./version-1.ts";

test("the real old worker can't change or take anything after the upgrade, and today's program finishes its case with one refund", async (t) => {
  const root = join(import.meta.dirname, ".."), ref = "cf32168c7b1f7eb9ad5187bc3338a21630300078", folder = join(root, ".data", `old-${ref.slice(0, 7)}`), archive = join(folder, "code.tar.gz"), w = await versionOne(), c = w.saved.cases.agreed, x = steps(() => w);
  assert.equal(w.saved.madeBy, ref); mkdirSync(folder, { recursive: true });
  if (existsSync(join(root, ".git"))) writeFileSync(archive, execFileSync("git", ["archive", "--format=tar.gz", ref], { cwd: root, maxBuffer: 64 * 1024 * 1024 }));
  else { const r = await fetch(`https://codeload.github.com/EM3K4/caseward/tar.gz/${ref}`); assert.ok(r.ok); writeFileSync(archive, Buffer.from(await r.arrayBuffer())); execFileSync("tar", ["xzf", archive, "--strip-components=1", "-C", folder]); }
  if (!existsSync(join(folder, "src"))) execFileSync("tar", ["xzf", archive, "-C", folder]);
  let output = ""; const old = fork(join(folder, "src/case/worker.ts"), { silent: true, execArgv: ["--no-warnings", "--optimize-for-size"], env: { PATH: process.env.PATH, DATABASE_URL: w.workerUrl, PROVIDER_URL: w.provider.url, WORKER_POLL_MS: "200", WORKER_TEST_LOG: "1", WORKER_ONLY_CASE: c.id, WORKER_TEST_PAUSE_AT: "after-sending-mark" } });
  for (const s of [old.stdout!, old.stderr!]) s.on("data", (d) => { output += d; });
  try {
    await until("the old worker to be in the middle of the refund", () => /^@after-sending-mark$/m.test(output));
    await prepareDatabase(w.adminUrl); const s = startSupervisor(w); let before: unknown; const record = () => w.one("SELECT (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM complaint_events x) AS e, (SELECT count(*) FROM evidence) AS v, (SELECT count(*) FROM messages) AS m, (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.action_key) FROM actions a) AS a, (SELECT to_jsonb(k) FROM complaints k WHERE id = $1) AS c", c.id);
    try { await until("today's program to finish the refund", x.isAt(c.id, "FOLLOWING_UP")); } finally { await s.stop(); }
    before = await record(); const requests = (await w.provider.control("ledger")).requests, seen = output.length; old.send("carry on");
    await until("the old worker to be refused", () => /42883/.test(output.slice(seen))); await moment(1_000); assert.deepEqual(await record(), before, "it changed nothing"); const n = await w.provider.count(c.orderId); assert.deepEqual(n, { requests: 1, refunds: 1 }, "and sent nothing the provider accepts"); assert.equal(old.exitCode, null, "and it was running all the while");
    t.diagnostic(`evidence: requests the provider took from the old worker: ${(await w.provider.control("ledger")).requests - requests}; for this order in all: requests ${n.requests}, refunds ${n.refunds}`);
    await x.finish(c); await x.exactlyOne(c);
  } finally { old.kill("SIGKILL"); await w.close(); }
});
