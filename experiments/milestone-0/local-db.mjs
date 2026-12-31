// The ONE local database. Starts a real PostgreSQL 18 server on 127.0.0.1, or joins the one already running for this folder.
import EmbeddedPostgres from "embedded-postgres"; import pg from "pg"; import { randomBytes } from "node:crypto"; import { createServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"; import { join } from "node:path";
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
export async function openLocalDb(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 }); const data = join(dir, "pg"), conf = join(dir, "connection.json");
  if (!existsSync(conf)) writeFileSync(conf, JSON.stringify({ port: await freePort(), password: randomBytes(18).toString("base64url") }), { mode: 0o600 }); // random local-only password, git-ignored
  const { port, password } = JSON.parse(readFileSync(conf)); const url = `postgresql://caseward:${password}@127.0.0.1:${port}/postgres`;
  const alive = async () => { const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1500 }); c.on("error", () => {}); try { await c.connect(); await c.end(); return true; } catch { return false; } };
  if (await alive()) return { url, data, joined: true, stop: async () => {} };              // left running by a killed supervisor: use it, never start a second
  const server = new EmbeddedPostgres({ databaseDir: data, user: "caseward", password, port, persistent: true, authMethod: "scram-sha-256", postgresFlags: ["-c", "listen_addresses=127.0.0.1"], onLog() {}, onError() {} });
  if (!existsSync(join(data, "PG_VERSION"))) await server.initialise();
  await server.start(); return { url, data, joined: false, pid: server.process.pid, stop: () => server.stop() };
}
