// Runs check-schema.mjs on a fresh embedded Postgres (no install, no account).
import EmbeddedPostgres from "embedded-postgres"; import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { spawnSync } from "node:child_process";
const port = 56000 + Math.floor(Math.random() * 3000), db = new EmbeddedPostgres({ databaseDir: join(mkdtempSync(join(tmpdir(), "schema-")), "d"), user: "lab", password: "lab", port, persistent: false, onLog() {}, onError() {} }); await db.initialise(); await db.start();
const r = spawnSync(process.execPath, ["check-schema.mjs"], { cwd: import.meta.dirname, stdio: "inherit", env: { ...process.env, DATABASE_URL: `postgresql://lab:lab@127.0.0.1:${port}/postgres` } }); await db.stop(); process.exit(r.status);
