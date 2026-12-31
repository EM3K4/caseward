// Runs the tests against a real PostgreSQL server: the one in TEST_DATABASE_URL, or a throwaway local one.  node tests/run.mjs [file ...]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
let url = process.env.TEST_DATABASE_URL, stop = async () => {};
if (!url) {
  if (process.getuid?.() === 0) { console.error("The local database can't run as the root user. Use an ordinary user, or set TEST_DATABASE_URL."); process.exit(1); }
  const { openLocalDb } = await import("../src/db/local.ts");
  const folder = mkdtempSync(join(tmpdir(), "caseward-test-")), db = await openLocalDb(folder);
  url = db.url; stop = async () => { await db.stop(); rmSync(folder, { recursive: true, force: true }); };
}
const args = process.argv.slice(2), options = args.filter((a) => a.startsWith("--")), files = args.filter((a) => !a.startsWith("--"));
const child = spawn(process.execPath, ["--no-warnings", "--test", "--test-concurrency=4", "--test-reporter=spec", ...options, ...(files.length ? files : ["tests/*.test.ts"])], { cwd: join(import.meta.dirname, ".."), stdio: "inherit", env: { ...process.env, TEST_DATABASE_URL: url } });
const code = await new Promise((r) => child.on("exit", r));
await stop();
process.exit(code ?? 1);
