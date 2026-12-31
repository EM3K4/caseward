# CASEWARD: interruption-recovery experiment

Shows that a complaint case survives `SIGKILL` at named points and still ends with **exactly one refund**, including the hardest case: the refund succeeds at the provider, and the worker dies before it hears back.

Standalone experiment, not the CASEWARD application, which has not been built yet. The shop, courier and refund provider are simulated. Workflow execution uses the real Omega framework, 1.17.2.

## You need
- Node.js 22.18 or later, npm and git
- Linux, run as a normal user (Postgres refuses to run as root). macOS and Windows have not been tested.
- No accounts and no API keys, except for the optional step 4

## Steps
```bash
git clone https://github.com/<OWNER>/caseward.git
cd caseward/experiments/recovery
npm ci                      # 1. exact pinned versions, including a private copy of PostgreSQL 18
npm run recovery            # 2. 20 cases killed at named points, about 30 s
npm run recovery:random     # 3. 12 cases killed at random times, about 30 s
npm run schema              # optional: 51 checks on the draft CASEWARD database rules, a few seconds
```
Optional step 4 repeats two of the kills with a real model. It uses about 10 of a free Groq key's daily requests. The key is typed at a hidden prompt, and is never written to a file or shell history:
```bash
read -rsp "Groq key: " GROQ_API_KEY; export GROQ_API_KEY
npm run recovery:real-model
unset GROQ_API_KEY
```
To use your own empty Postgres database, set `DATABASE_URL` first.

## What you should see
The last line of step 2 should read: `SCRIPTED MODEL (not an LLM) | ... | 20 cases, 21 SIGKILLs, 0 unexpected`. The command exits non-zero if anything differs. Random runs have a varying number of kills.

`refund requests` counts calls that reached the provider. `refunds made` counts rows in the provider's own ledger, which lives in a different process from the worker.

The `CONTROL` row is meant to show **2 refunds**. It turns our protection off to show what a blind retry does.

## Exact interruption points
| Point | State at the moment of the kill | What recovery does |
|---|---|---|
| `during-investigation` | Inside the agent's first tool call | Repeats the read-only investigation step |
| `before-intent` | Refund step entered, nothing recorded | Starts the action normally |
| `after-intent` | Action recorded, provider not called | Sends once |
| `after-sending-mark` | Marked SENDING, provider not called | Looks up, finds nothing, looks again, sends once |
| **`provider-committed`** | **Provider has saved the refund. No reply was sent, and our database still says SENDING** | **Looks up, finds it, records it. Does not send again** |
| `after-provider-reply` | Reply received, not saved | Same |
| `after-result-recorded` | Saved by us, but Omega has no checkpoint for the step | Reads our record. Does not send again |
| `after-lookup` | Second kill, during recovery itself | Looks up again |
| `during-verification` | Settlement event delivered, being verified | Verifies again |

In the `lookup down on recovery` row the provider cannot be queried, so the action becomes `UNKNOWN` and nothing is re-sent.

## Limits
- The scripted model is a fixed function. It tests recovery, not intelligence.
- One machine only. Loss of the database itself is not tested.
- If a provider has no idempotency keys, "not found" could mean "still arriving". This experiment does not test sending again in that case.
