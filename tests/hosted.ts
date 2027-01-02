// Runs the tests on the hosted services, one file at a time, and shows the results on a plain page. A test deployment, not the application.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { openClient } from "../src/db/connect.ts";
import { watchMemory } from "./evidence.ts";

const { DATABASE_URL, PORT = "10000", PATH, CHECK_REF = "local copy" } = process.env;
if (!DATABASE_URL) { console.error("DATABASE_URL is needed"); process.exit(1); }
// The hosted runner unpacks this code two folders below its packages. The worker may read only packages beside its own code, as after a normal install.
const root = join(import.meta.dirname, ".."), beside = join(root, "node_modules"), above = join(root, "../../node_modules");
if (!existsSync(beside) && existsSync(above)) cpSync(above, beside, { recursive: true });
/** The application under test. This branch only adds tests, so every application file must be the same, byte for byte, as in that commit. */
export const application = "d8698e25e48aa77755f277487d327d62dc3c3ea9";
async function sameApplication() {
  const folder = join(root, ".data/application"), list = (at: string, d = ""): string[] => readdirSync(join(at, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(at, `${d}${e.name}/`) : [`${d}${e.name}`])).sort();
  mkdirSync(folder, { recursive: true }); const got = await fetch(`https://codeload.github.com/EM3K4/caseward/tar.gz/${application}`); if (!got.ok) throw new Error(`could not fetch the application commit: ${got.status}`);
  writeFileSync(join(folder, "code.tgz"), Buffer.from(await got.arrayBuffer())); execFileSync("tar", ["xzf", "code.tgz", "--strip-components=1"], { cwd: folder });
  const of = (at: string) => { const hash = createHash("sha256"), files = [...list(join(at, "src")).map((f) => `src/${f}`), "package.json", "package-lock.json"]; for (const f of files) hash.update(f).update("\0").update(readFileSync(join(at, f))); return { n: files.length, print: hash.digest("hex") }; };
  const theirs = of(folder), ours = of(root); if (theirs.print !== ours.print) throw new Error("the application code here is not the commit under test");
  return `application commit ${application}: all ${ours.n} files identical, sha256 ${ours.print}`;
}
const proof = await sameApplication(); console.log(proof);
if (/^(live|load)$/.test(process.env.CHECK_MODE ?? "")) { await import("./hosted-live.ts"); await new Promise(() => {}); }

// "file" or "file:part". Large files run in parts, each in its own process, so the free plan's memory is enough.
const parts = { dispatch: ["handing over and checking again", "several senders at once", "the dispatcher is killed (before|permitted)", "the whole program is asked", "one call is at most one request"],
  recovery: ["one refund, wherever", "owning a case", "Omega's tables|the refund happens|provider down|new evidence|the provider refuses", "a connection cut|the simulated provider keeps|database cut off|no lasting disk", "every worker connection"],
  "r4-database": ["the worker's", "the dispatcher's", "every login tries", "a dispatcher that wakes|as soon as somebody"], "r4-dispatch": ["frozen at each point", "a storm of random", "whole programs"] } as Record<string, string[]>;
const all = ["fairness", "r4-database", "r4-dispatch", "r4-provider", "late-sender", "late-answer", "refused", "repeats", "authority", "dispatch", "providers", "old-program", "supervisor", "takeover", "real-limits", "protection", "upgrades", "watch", "rules", "journey", "recovery", "workers", "random-kills"];
const files = (process.env.CHECK_FILES?.split(",").filter((f) => all.includes(f)) ?? all).flatMap((f) => parts[f]?.map((p) => `${f}:${p}`) ?? [f]), lines: string[] = [proof], started = Date.now();
/** Every test must belong to exactly one part, or it would be left out without a word. The names are read from the file. */
for (const f of new Set(files.filter((x) => x.includes(":")).map((x) => x.split(":")[0]!))) {
  const source = readFileSync(join(root, `tests/${f}.test.ts`), "utf8").split("\n"); let group = "";
  for (const line of source) {
    if (/^test\(/.test(line)) group = ""; const g = /^describe\(["`](.+?)["`], /.exec(line)?.[1]; if (g) group = g;
    const t = /^ *(?:for \(.*?\) )?test\((["`])(.+?)\1, /.exec(line)?.[2]; if (!t || t.startsWith("${half")) continue; // the two halves are named in the parts themselves
    const n = parts[f]!.filter((p) => new RegExp(p).test(`${group} ${t}`)).length; if (n !== 1) throw new Error(`${f}: "${group} ${t}" is in ${n} parts`);
  }
}
let state = "running";
const seconds = () => Math.round((Date.now() - started) / 1000);
const memory = watchMemory();
const say = (line: string) => { lines.push(line); console.log(line); };
const plain = (text: string) => stripVTControlCharacters(text).replace(/postgres(ql)?:\/\/\S+/g, "[url]").replace(/\b[\w.-]+\.(supabase\.(com|co)|render\.com)\b/g, "[host]");

createServer((request, response) => {
  if (request.url === "/health") return response.end("ok");
  response.setHeader("content-type", "text/plain; charset=utf-8");
  response.end(`CASEWARD: milestone 1 checks on the hosted database\nTest deployment, not the application. Shops, couriers and refunds are simulated, and the AI is scripted.\nCode: ${CHECK_REF}\nState: ${state}, ${seconds()} s\n\n${lines.join("\n")}\n`);
}).listen(Number(PORT), "0.0.0.0");

// Render's free plan sleeps after 15 minutes without a visitor. Visit ourselves, only while the tests run.
const { RENDER_EXTERNAL_URL } = process.env, awake = RENDER_EXTERNAL_URL ? setInterval(() => void fetch(`${RENDER_EXTERNAL_URL}/health`).catch(() => {}), 300_000) : undefined;

// During a deploy, Render keeps the old copy running for a while. Only one copy may use the test record, so wait for the other to stop.
const turn = await openClient(DATABASE_URL, "hosted-check");
say("Waiting for any earlier check to stop");
while (!(await turn.query("SELECT pg_try_advisory_lock(hashtextextended('caseward:hosted-check', 0)) AS mine")).rows[0].mine) await new Promise((r) => setTimeout(r, 2_000));

let failed = false;
for (const entry of files) {
  const [file, part] = entry.split(":"), began = Date.now();
  say(`== ${file}${part ? `: ${part}` : ""}`);
  const child = spawn(process.execPath, ["--no-warnings", "--optimize-for-size", "--test-reporter=spec", ...(part ? [`--test-name-pattern=${part}`] : []), `tests/${file}.test.ts`], { cwd: root, env: { PATH, TEST_DATABASE_URL: DATABASE_URL, TEST_HOSTED: "1" } });
  let rest = "";
  child.stdout.on("data", (d) => {
    const parts = (rest + plain(String(d))).split("\n"); rest = parts.pop()!;
    for (const line of parts) if (/^\s*(✔|✖|﹣|ℹ (?!tests|suites|cancelled|todo|duration))/.test(line) || /error\b.*: |^\s+[+-] |sent before|never:|^\s+assert\.|own login/i.test(line)) say(line);
  });
  child.stderr.on("data", (d) => { const text = plain(String(d)); if (!/TERMINATION NOTICE/.test(text)) say(text.trim().slice(0, 300)); });
  const code = await new Promise((r) => child.once("exit", (c, signal) => r(c ?? signal)));
  say(`${Math.round((Date.now() - began) / 1000)} s. Memory: ${memory(true)}; so far: ${memory()}`);
  if (code !== 0) { failed = true; say(`${file} ended with ${code}`); }
}
clearInterval(awake);
say(`Memory: ${memory()}`);
state = failed ? "FINISHED WITH FAILURES" : "FINISHED, ALL PASSED";
say(`${state} after ${seconds()} s`);
await turn.end();
