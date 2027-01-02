// CASEWARD's one entry point: a web server and the supervisor in this process, and the worker in its own.
// Without DATABASE_URL it uses the local database. Without PROVIDER_URL it starts the SIMULATED courier and payment provider.
// The payment provider's token stays in this process. The worker gets the courier's address and its own database login, nothing else.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { openLocalDb } from "../db/local.ts";
import { prepareDatabase, prepareSimulator } from "../db/setup.ts";
import { paymentsClient } from "../dispatch/payments.ts";
import { withLimits } from "./limits.ts";
import { supervise } from "./supervisor.ts";

// Without this, any process of the same user can switch on a debugger here and read this process's logins.
if (!process.execArgv.includes("--disable-sigusr1")) { console.error("Start CASEWARD with: npm start"); process.exit(1); }

const { DATABASE_URL, DATABASE_CA, PROVIDER_URL, PROVIDER_TOKEN, PROVIDER_NAME = "simulated", PORT = "3000", HOST = "127.0.0.1", PATH, CASEWARD_LIMITS, WORKER_POLL_MS } = process.env;
// A real provider must be entered in the database, which insists on repeat protection. It can't come in under a simulated one's name.
if (PROVIDER_URL && /^simulated(-|$)/.test(PROVIDER_NAME) && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(PROVIDER_URL).hostname)) { console.error("PROVIDER_URL leads to another computer, but PROVIDER_NAME says that the provider is simulated. A simulated provider runs on this machine"); process.exit(1); }
let supervisor: ReturnType<typeof supervise> | undefined, stopping = false, closeDb = async () => {};

// Says only whether this process can serve. A waiting complaint or a worker being replaced is not a reason to restart the service.
const web = createServer((request, response) => {
  if (request.url !== "/health") return void response.writeHead(404).end();
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ serving: true, work: supervisor?.status() ?? { state: "PREPARING" } }));
}).listen(Number(PORT), HOST, () => console.log(`CASEWARD is on http://${HOST}:${(web.address() as { port: number }).port}/health`));

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, async () => {
  if (stopping) return; stopping = true;
  await supervisor?.stop(); await closeDb(); web.close(); process.exit(0);
});

const local = DATABASE_URL ? undefined : await openLocalDb(fileURLToPath(new URL("../../.data", import.meta.url)));
if (local) closeDb = local.stop;
let urls: Awaited<ReturnType<typeof prepareDatabase>> | undefined;
for (let wait = 1_000; !urls && !stopping; wait = Math.min(wait * 2, 60_000)) {
  try { urls = await prepareDatabase(DATABASE_URL ?? local!.url); } catch (error) {
    console.error(`the database could not be prepared (${(error as { code?: string }).code ?? (error as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "[url]")}). Trying again in ${wait / 1000} s`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

if (PROVIDER_URL && !PROVIDER_TOKEN) { console.error("PROVIDER_URL needs PROVIDER_TOKEN"); process.exit(1); }
let provider = PROVIDER_URL;
const token = PROVIDER_TOKEN ?? randomBytes(24).toString("hex");
if (!provider && !stopping) {
  // It must remember every refund it made, even after a restart, or it would make one again. A free host has no lasting disk.
  const ledger = local ? { LEDGER_FILE: fileURLToPath(new URL("../../.data/simulated-ledger.jsonl", import.meta.url)) } : { LEDGER_URL: await prepareSimulator(DATABASE_URL!) };
  const simulator = fork(fileURLToPath(new URL("../providers/simulated.ts", import.meta.url)), { execArgv: ["--no-warnings"], env: { PATH, PROVIDER_TOKEN: token, PROVIDER_NAME, ...(DATABASE_CA ? { DATABASE_CA } : {}), ...ledger } });
  provider = `http://127.0.0.1:${await new Promise<number>((r) => simulator.once("message", (m: any) => r(m.port)))}`;
  simulator.on("exit", () => { if (!stopping) console.error("the simulated courier and payment provider has stopped. Restart CASEWARD to bring it back"); });
  process.on("exit", () => simulator.kill());
  console.log("The courier and the payment provider are SIMULATED");
}

const limits = CASEWARD_LIMITS ? JSON.parse(CASEWARD_LIMITS) : undefined;
if (urls && provider && !stopping) supervisor = supervise({
  supervisorUrl: urls.supervisor, limits, dispatch: { dispatcherUrl: urls.dispatcher, provider: PROVIDER_NAME, payments: paymentsClient(provider, token, withLimits(limits).send) },
  workerEnv: { DATABASE_URL: urls.worker, COURIER_URL: provider, ...(PATH ? { PATH } : {}), ...(DATABASE_CA ? { DATABASE_CA } : {}), ...(WORKER_POLL_MS ? { WORKER_POLL_MS } : {}) },
});
