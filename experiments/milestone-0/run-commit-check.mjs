// Fetches one exact commit of this public repository and runs its hosted tests with the packages already installed here. Never returns.
import { spawn } from "node:child_process"; import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
const ref = process.env.CHECK_REF; if (!/^[0-9a-f]{40}$/.test(ref)) { console.error("CHECK_REF must be a full commit id"); process.exit(1); }
const dir = join(import.meta.dirname, ".data", ref); mkdirSync(dir, { recursive: true });
const r = await fetch(`https://codeload.github.com/EM3K4/caseward/tar.gz/${ref}`); if (!r.ok) { console.error(`could not fetch the commit: ${r.status}`); process.exit(1); }
writeFileSync(join(dir, "code.tgz"), Buffer.from(await r.arrayBuffer()));
await new Promise((ok, no) => spawn("tar", ["xzf", "code.tgz", "--strip-components=1"], { cwd: dir, stdio: "inherit" }).on("exit", (c) => (c === 0 ? ok() : no(new Error("could not unpack")))));
const child = spawn(process.execPath, ["--no-warnings", "tests/hosted.ts"], { cwd: dir, stdio: "inherit", env: process.env });
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s));
process.exit(await new Promise((ok) => child.on("exit", (c) => ok(c ?? 1))));
