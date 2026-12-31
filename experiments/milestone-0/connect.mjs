// Connection settings shared by the probe. Remote databases must present a certificate we can verify; there is no "skip verification" option.
import pg from "pg"; import { readFileSync } from "node:fs";
// Supabase's public root certificate, from the address in its documentation. It is not a secret.
const certificate = (host) => process.env.DATABASE_CA || (/\.supabase\.(com|co)$/.test(host) ? readFileSync(new URL("supabase-root-2021.crt", import.meta.url), "utf8") : undefined);
export const connection = (raw) => { const u = new URL(raw); const local = ["127.0.0.1", "localhost"].includes(u.hostname); u.search = ""; return { connectionString: u.toString(), ...(local ? {} : { ssl: { rejectUnauthorized: true, ca: certificate(u.hostname) } }), connectionTimeoutMillis: 15000 }; };
export const pool = (raw, name, max = 3) => { const p = new pg.Pool({ ...connection(raw), max, application_name: name }); p.on("error", () => {}); return p; };
export const client = async (raw, name) => { const c = new pg.Client({ ...connection(raw), application_name: name }); c.on("error", () => {}); await c.connect(); return c; };
// Through Supabase's pooler a custom login is written "role.project-ref"
export const loginAs = (raw, role, password) => { const u = new URL(raw); const ref = decodeURIComponent(u.username).split(".")[1]; u.username = ref ? `${role}.${ref}` : role; u.password = password; return u.toString(); };
// Errors are shown on a public page: keep the reason, drop anything that could identify or unlock the database
export const safe = (e) => String(e?.code ? `${e.code}: ${e.message}` : e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, "[url]").replace(/\b[\w.-]+\.(supabase\.(com|co)|render\.com)\b/g, "[host]").replace(/"[^"]*"/g, '"…"').slice(0, 200);
