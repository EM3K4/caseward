// A parent with the real supervisor and the real worker, for tests/protection.test.ts only: it can leave the worker's protection off, which the real program can't.
import { fileURLToPath } from "node:url";
import { paymentsClient } from "../../src/dispatch/payments.ts";
import { supervise, workerFlags } from "../../src/run/supervisor.ts";
const { SUPERVISOR_URL, DISPATCHER_URL, PROVIDER_CREDENTIAL, WORKER_URL, PROVIDER_URL, PATH, PROTECT_WORKER, LIMITS, ATTACK_PORT, ATTACK_FILE } = process.env, attack = fileURLToPath(new URL("attack.mjs", import.meta.url));
supervise({
  supervisorUrl: SUPERVISOR_URL!, limits: JSON.parse(LIMITS!), dispatch: { dispatcherUrl: DISPATCHER_URL!, provider: "simulated", payments: paymentsClient(PROVIDER_URL!, PROVIDER_CREDENTIAL!) },
  workerEnv: { DATABASE_URL: WORKER_URL!, COURIER_URL: PROVIDER_URL!, PATH: PATH!, WORKER_POLL_MS: "50", ATTACK_PORT: ATTACK_PORT!, ATTACK_FILE: ATTACK_FILE! },
  flags: [...workerFlags.filter((f) => PROTECT_WORKER || !/^--(permission|allow-)/.test(f)), ...(PROTECT_WORKER ? [`--allow-fs-read=${attack}`] : []), "--import", attack],
});
