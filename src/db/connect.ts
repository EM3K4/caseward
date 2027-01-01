// Database connections. A remote database must show a certificate we can verify; there is no option to skip that.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";

// Supabase's public root certificate, from its documentation. Not a secret.
const certificate = (host: string) =>
  process.env.DATABASE_CA || (/\.supabase\.(com|co)$/.test(host) ? readFileSync(new URL("supabase-root-2021.crt", import.meta.url), "utf8") : undefined);

const settings = (raw: string) => {
  const url = new URL(raw);
  const local = ["127.0.0.1", "localhost"].includes(url.hostname);
  url.search = "";
  return { connectionString: url.toString(), connectionTimeoutMillis: 15_000, ...(local ? {} : { ssl: { rejectUnauthorized: true, ca: certificate(url.hostname) } }) };
};

/** With a limit, a database operation that takes longer fails, and its connection is closed rather than reused. */
export const openPool = (url: string, name: string, max = 4, limitMs?: number) => {
  const pool = new pg.Pool({ ...settings(url), max, application_name: name, ...(limitMs ? { connectionTimeoutMillis: limitMs, query_timeout: limitMs } : {}) });
  if (limitMs) pool.on("connect", (client: any) => {
    const query = client.query.bind(client);
    client.query = (...args: unknown[]) => { const answer = query(...args); answer?.catch?.((error: Error) => { if (error.message === "Query read timeout") client.connection.stream.destroy(); }); return answer; };
  });
  // A dropped connection must never stop the process. An idle one is replaced on next use; one in use makes its next query fail,
  // which the caller handles. Without the second line, a drop between two queries would crash the worker.
  pool.on("error", () => {});
  pool.on("connect", (client) => { client.on("error", () => {}); });
  return pool;
};

export const openClient = async (url: string, name: string) => {
  const client = new pg.Client({ ...settings(url), application_name: name });
  client.on("error", () => {});
  await client.connect();
  return client;
};

export type Role = "caseward_web" | "caseward_worker" | "caseward_supervisor" | "caseward_dispatcher" | "caseward_simulator";

// Each limited login's password is derived from the owner's, so it never has to be stored anywhere.
export const loginFor = (adminUrl: string, role: Role) => {
  const url = new URL(adminUrl);
  const password = createHmac("sha256", decodeURIComponent(url.password)).update(`caseward login ${role}`).digest("hex");
  const project = decodeURIComponent(url.username).split(".")[1]; // through Supabase's pooler a login is written "role.project"
  url.username = project ? `${role}.${project}` : role;
  url.password = password;
  return { url: url.toString(), password };
};

export type Db = { query: <T extends pg.QueryResultRow = any>(text: string, values?: unknown[]) => Promise<pg.QueryResult<T>> };

export const inTransaction = async <T>(client: pg.ClientBase, work: () => Promise<T>): Promise<T> => {
  await client.query("BEGIN");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
};

// Reasons the database refuses something. Matches the codes listed at the top of schema.sql and in upgrades/003.
export const refusal = { newEvidence: "CW001", notAuthorised: "CW002", outdatedWorker: "CW003", notAllowed: "CW004", wrongVersion: "CW005" } as const;
export const codeOf = (error: unknown): string | undefined => {
  for (let e = error as any, depth = 0; e && depth < 6; e = e.cause, depth++) {
    if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
    if (typeof e.sqlState === "string") return e.sqlState;
  }
  return undefined;
};
