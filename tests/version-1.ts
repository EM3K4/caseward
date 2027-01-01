// A database exactly as commit cf32168 (version 1) left it: nine synthetic cases at every stage, three of them cut off by killed workers.
// Today's program can't make version 1 rows any more, because the database refuses it.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProvider, world, wrongAddress, type World } from "./helpers.ts";

type Name = "open" | "waiting" | "person" | "agreed" | "following" | "finished" | "investigating" | "unsent" | "sent";
type Saved = { madeBy: string; cases: Record<Name, { id: string; orderId: string; status: string }>; ledger: object[]; tables: Record<string, Record<string, unknown>[]> };

export async function versionOne(): Promise<World & { saved: Saved }> {
  const w = await world({}, []), text = readFileSync(new URL("fixtures/version-1.json", import.meta.url), "utf8");
  // Move every saved time forward by the same amount, so that deadlines are as far away as on the day it was saved.
  const saved = JSON.parse(text) as Saved, last = Math.max(...saved.tables["caseward.complaint_events"]!.map((e) => Date.parse(e.at_demo as string))), shift = Date.now() - last;
  const moved = (value: any): any => typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+(\+00:00|Z)$/.test(value) ? new Date(Date.parse(value) + shift).toISOString() : Array.isArray(value) ? value.map(moved) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, moved(v)])) : value;
  const client = await w.admin.connect();
  try {
    await client.query("BEGIN; SET LOCAL session_replication_role = replica"); // these rows were already checked when they were made
    await client.query(`TRUNCATE ${Object.keys(saved.tables).join(", ")} CASCADE`);
    for (const [table, rows] of Object.entries(saved.tables)) if (rows.length) {
      const columns = Object.keys(rows[0]!).join(", ");
      await client.query(`INSERT INTO ${table} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1)`, [JSON.stringify(moved(rows))]);
    }
    for (const { s, t, c } of (await client.query("SELECT pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) AS s, format('%I.%I', table_schema, table_name) AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'caseward'")).rows)
      if (s) await client.query(`SELECT setval('${s}', coalesce((SELECT max(${c}) FROM ${t}), 0) + 1, false)`);
    await client.query("COMMIT");
  } finally { client.release(); }
  const ledger = join(mkdtempSync(join(tmpdir(), "caseward-ledger-")), "ledger.jsonl"); writeFileSync(ledger, saved.ledger.map((e) => JSON.stringify(e) + "\n").join(""));
  w.provider.stop(); w.provider = await startProvider(ledger); w.options.courier = w.provider.courier;
  for (const [name, c] of Object.entries(saved.cases)) await w.provider.control("scans", { orderId: c.orderId, scans: name === "person" ? { status: "DELIVERED", address: "Flat 4B, Rose Court, 560034", otpVerified: true } : wrongAddress });
  return Object.assign(w, { saved });
}
