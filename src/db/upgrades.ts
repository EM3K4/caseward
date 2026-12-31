// Brings a database up to the version this program needs, without losing anything in it.
// Version 1 is schema.sql, which never changes again. Each later version is one numbered file in upgrades/, which never changes once released.
// A new database gets version 1 and then every upgrade, so new and upgraded databases are built the same way.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { Db } from "./connect.ts";

export type Upgrade = { version: number; name: string; sql: string; fingerprint: string };

// The same on every computer, whichever line endings its copy of the file has
export const fingerprint = (sql: string) => createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
export const upgradeFrom = (version: number, name: string, sql: string): Upgrade => ({ version, name, sql, fingerprint: fingerprint(sql) });

export const loadUpgrades = (folder = new URL("upgrades/", import.meta.url)): Upgrade[] =>
  readdirSync(folder).filter((file) => file.endsWith(".sql")).sort().map((file, i) => {
    const [, number, name] = /^(\d{3})-([a-z0-9-]+)\.sql$/.exec(file) ?? [];
    if (Number(number) !== i + 2) throw new Error(`${file}: upgrades must be numbered 002, 003 and so on, with none missing or repeated`);
    return upgradeFrom(i + 2, name!, readFileSync(new URL(file, folder), "utf8"));
  });

/** The database version this copy of the program is made for. */
export const programVersion = 1 + loadUpgrades().length;

/** Call inside a transaction that holds the setup lock. If anything fails, that transaction undoes all of it. */
export async function applyUpgrades(admin: Db, upgrades: Upgrade[]) {
  const applied = (await admin.query("SELECT * FROM caseward.schema_version ORDER BY version")).rows as { version: number; fingerprint?: string | null }[];
  const needed = 1 + upgrades.length, version = applied.at(-1)?.version;
  if (!version || version > needed) throw new Error(`the database is at schema version ${version ?? "unknown"}, this program knows only up to ${needed}`);
  if (applied.some((a, i) => a.version !== i + 1)) throw new Error("the database's upgrade history has a gap, so it was left alone");
  for (const a of applied.slice(1)) {
    const mine = upgrades[a.version - 2]!;
    if (a.fingerprint !== mine.fingerprint) throw new Error(`upgrade ${a.version} (${mine.name}) is not the one this database received, so it was left alone`);
  }
  // A stuck worker could hold a table for ever. Give up instead of waiting: nothing is changed, and the next start tries again.
  await admin.query("SELECT set_config('lock_timeout', '10s', true), set_config('search_path', 'caseward, pg_temp', true)");
  for (const u of upgrades.slice(version - 1)) {
    try {
      await admin.query(u.sql);
      await admin.query("INSERT INTO caseward.schema_version (version, name, fingerprint) VALUES ($1, $2, $3)", [u.version, u.name, u.fingerprint]);
    } catch (error) {
      throw new Error(`upgrade ${u.version} (${u.name}) failed, so nothing was changed: ${(error as Error).message}`, { cause: error });
    }
  }
  // A worker made for the old version may still hold a case. This shuts it out, and the version check stops it taking another.
  if (version < needed) await admin.query("UPDATE caseward.complaints SET owner_epoch = owner_epoch + 1");
}
