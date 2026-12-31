// The one local database: a real PostgreSQL 18 server on 127.0.0.1, installed by npm. Joins the server already running for this folder, if any.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { openClient } from "./connect.ts";

export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

export async function openLocalDb(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const data = join(folder, "pg"), saved = join(folder, "connection.json");
  // A random password for this computer only. The folder is ignored by git.
  if (!existsSync(saved)) writeFileSync(saved, JSON.stringify({ port: await freePort(), password: randomBytes(18).toString("base64url") }), { mode: 0o600 });
  const { port, password } = JSON.parse(readFileSync(saved, "utf8"));
  const url = `postgresql://caseward:${password}@127.0.0.1:${port}/postgres`;
  const running = await openClient(url, "caseward-check").then((c) => c.end().then(() => true), () => false);
  if (running) return { url, stop: async () => {} }; // left by a killed supervisor: use it, never start a second

  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const server = new EmbeddedPostgres({ databaseDir: data, user: "caseward", password, port, persistent: true, authMethod: "scram-sha-256", postgresFlags: ["-c", "listen_addresses=127.0.0.1"], onLog() {}, onError() {} });
  if (!existsSync(join(data, "PG_VERSION"))) await server.initialise();
  await server.start();
  return { url, stop: () => server.stop() };
}
