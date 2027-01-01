# CASEWARD architecture

31 December 2026. Approved by the owner. **Milestone 1 is built: the shared record, stages, safe actions and recovery. There is no AI, web page or live Future AGI connection yet.** Results: [milestone-1.md](milestone-1.md).

Future AGI Hacks · Problem Statement 04, Customer Support and Experience · Track 01, Best Agent for a Real Job

How to read the labels:
- **[tested]** I ran it, and the result is in `evidence-record.md`.
- **[docs]** From the provider's own pages, read through search summaries. Not tried on a real account.
- **[design]** Proposed, not yet proven.

## 1. Product architecture

> A conversation ending doesn't mean a complaint is resolved.

CASEWARD takes a complaint that a parcel marked delivered never arrived. It investigates, follows the business's own policy, gets human approval where needed, carries out the remedy once, and follows the promise until it is kept or escalated.

```
  Customer page    Business page    Judge controls
        └───────────────┼───────────────┘
                  ┌─────▼──────┐
                  │ Web server │  sign-in, permissions, forms. No AI keys.
                  └─────┬──────┘
                  ┌─────▼──────────────────────────────┐
                  │ Postgres: the one shared record    │
                  │  caseward.*  complaint, evidence,  │
                  │              approvals, actions    │
                  │  omega.*     workflow checkpoints  │
                  └─────▲──────────────────────────────┘
                  ┌─────┴──────┐    ┌─ Groq: AI model
   Supervisor ───>│   Worker   │───>├─ Future AGI: traces, scores
   (start/kill)   │  (Omega)   │    └─ SIMULATED courier
                  └────────────┘
   Dispatcher ───────────────────────> SIMULATED refund provider
   (with the supervisor)
```

| Part | Job | Cannot |
|---|---|---|
| Web server | Pages, sign-in, saving what people submit | Create an action or read Omega's tables **[tested as database permissions]**; change a status **[design]** |
| Worker | Runs one Omega workflow per complaint | Approve anything, send a refund, or record that one happened **[tested]** |
| Postgres | Single source of truth. Gives each permission to send | |
| Dispatcher, in the web server's process | Sends approved actions, one permission at a time **[tested]** | Read or change a table directly, or choose what to send **[tested]** |
| Simulated providers | Separate process, own ledger | Be shown as real integrations |
| Supervisor, in the web server's process | Starts one worker, watches it, replaces it after it has ended **[tested]**; offers the judge's Kill control **[design]** | Read a complaint **[tested as database permissions]**; replace a worker without a trace: the case's history says one was lost **[tested]** |

**What CASEWARD is for.** The vision is five kinds of complaint: missing deliveries, late or stuck orders, cancellations and refunds, address changes, and general order support. This version builds **one, missing delivery**, all the way through. The other four are not built and will not be shown as working.

**How the agent should behave.** It works for the customer and stays loyal to the evidence. It is warm, remembers the whole case, and gets in touch before being asked. It never claims more than the evidence shows.

**Voice.** Press to talk, with typing always available. Planned after the core workflow, and the first thing to go if time runs short.

Built in TypeScript: a small Node web server, a React front end, and Omega pinned to 1.17.2.

## 2. Two experiences, one record

| | Customer | Business |
|---|---|---|
| Main screen | Their complaint, current status, what happens next and by when | Queue: approvals needed, overdue promises, cases needing a person |
| Sees | Shared evidence, promises, messages | The same record, plus private notes, policy reasoning and full audit |
| Can do | Report, answer questions, add evidence, confirm or reject the fix, reopen | Acknowledge, approve or decline with a reason, answer the agent, publish a new policy version |
| Never sees | Private business notes, policy internals, other customers | Other businesses' cases |

**Two business roles.** A **manager** may approve or decline refunds and replacements, decline a case, and publish policy. Ordinary **staff** may acknowledge, add notes, approve a courier trace, ask for another look, or suggest a refund that a manager must still approve. The database enforces this **[tested]**.

The customer always sees who the case is waiting on: them, the business, the courier or payment provider, or CASEWARD **[tested in the record; no page yet]**.

Every fact shows its source and time. Actions are labelled at one of four stages: **proposed, approved, executed, verified**. "The business has seen this" appears only after a signed-in business user acknowledges it.

## 3. Shared record and permissions
- The server checks permission on every request.
- The database filters rows by signed-in user as a second lock, so a page that forgets to check still can't leak another customer's case **[tested]**.
- Private business evidence is hidden from customers by the database itself **[tested]**.
- The web server can't write as "the agent", invent courier evidence, or approve in a colleague's name **[tested]**.

## 4. Database

Schema: `src/db/schema.sql`, which is version 1 and no longer changes, plus the numbered files in `src/db/upgrades/`. Every database is brought up to date before any worker starts. An upgrade that can't finish changes nothing **[tested]**. It replaces the draft in `experiments/recovery/schema`. The diagram shows the main tables.

```
businesses ─< users, policies (versioned), orders
orders ─< complaints ─┬─< evidence >─< findings
                      ├── policy copy (version, contents, fingerprint)
                      ├─< proposals ──1 approvals ──1 actions ─< action_attempts
                      ├─< business requests (reminders, escalation)
                      ├─< commitments (promises)
                      ├─< messages ─< message_claims ─> evidence / approval / action
                      ├─< confirmations, acknowledgements
                      └─< complaint_events (audit)
Also: demo_clock. Added with the milestones that use them: lessons, eval_runs, eval_results
```

Rules the database enforces, whatever the application or AI does:

| Rule | Checked by trying to |
|---|---|
| One live refund or replacement per order | Add a replacement on top of a refund |
| Action needs policy permission or a matching approval | Refund without permission; change the amount |
| New evidence cancels an approval, up to the moment of sending | Add evidence after approval, and at the same instant as sending |
| Only a manager may decide on a refund | Approve as staff, another business, the customer or the judge |
| A case keeps the policy it was opened under | Publish a new policy while a case is open; edit the saved copy |
| A case can't wait on the business without a reminder clock running | Let the business stay silent |
| An outdated worker can't write to the record or to Omega's checkpoints | Let a cut-off worker carry on after another took its case, on the same machine and on another |
| `RESOLVED` needs a verified outcome and customer confirmation | Resolve while the customer is silent |
| A reopened case can't close on old proof | Reuse the first round's refund |
| An established fact needs evidence from the same case | Save one without any |
| A message can't claim more than happened | Say "refunded" when only approved |
| Evidence, approvals, policies and audit can't be edited | Change evidence |
| Status changes are audited automatically | Compare the full trail |

## 5. Complaint lifecycle

```
OPEN → INVESTIGATING → AWAITING_APPROVAL → ACTION_IN_PROGRESS → FOLLOWING_UP → AWAITING_CUSTOMER
          ↕       ↘          ↓                    ↓                  ↓             ├→ RESOLVED
     NEEDS_INFO    HUMAN_REVIEW ←─────────────────┴──────────────────┘             └→ UNCONFIRMED
                       └→ DECLINED        Any closed state can be REOPENED → INVESTIGATING
```

| Status | Meaning |
|---|---|
| AWAITING_APPROVAL | An action is proposed; an authorised person must decide. New evidence sends it back to INVESTIGATING |
| FOLLOWING_UP | A promise exists, with an owner and due date |
| AWAITING_CUSTOMER | Outcome verified, customer asked to confirm |
| **RESOLVED** | Verified **and** confirmed by the customer |
| **UNCONFIRMED** | Verified, customer silent. **Never counted as resolved** |
| DECLINED | A person declined, with a reason. Not counted as resolved |

**When the business doesn't respond.** The policy sets the hours. By default there is a reminder every 24 hours and escalation to managers after 72, all on the demo clock. The customer is told each time. Silence never approves anything **[tested]**.

**What counts as new evidence.** Anything a person adds, and any courier or order record that differs from the last reading. Reading the same record again doesn't count. The provider's reports about CASEWARD's own action don't count either.

## 6. Agent and orchestration

**Built differently from the first plan:** each complaint has two Omega workflows, not one. The first investigates and proposes. The second acts, waits and verifies. The approval sits between them in CASEWARD's own record. An approval can now lapse and be asked for again, and one long workflow could not go back safely.

| Step | Decided by |
|---|---|
| 1. Investigate with read-only tools | **AI** plans and chooses tools |
| 2. Check every finding cites real evidence | Code |
| 3. Recommend: refund, replace, trace, ask or escalate | **AI** |
| 4. Check the business's policy version | Code |
| 5. Wait for approval | Business user |
| 6. Act | Code, section 8 |
| 7. Write the update, with a list of its claims | **AI** |
| 8. Check claims against records | Code, plus an Omega guardrail |
| 9. Wake when a promise is due, then chase or escalate | Scheduler, then **AI** |
| 10. Verify, then ask the customer | Code, then customer |

- **The AI has no tool that can move money.** Hidden instructions in a complaint can't trigger a refund.
- **Refunds:** in the demo policy, every refund needs human approval. A business may explicitly permit some refunds in its own policy; if it says nothing, approval is needed. CASEWARD has no built-in amount.
- **When it doesn't know,** it says what is missing, then asks or hands over with a summary.

## 7. Worker and interruption recovery

1. Take a Postgres lock for the complaint, so there is one owner.
2. Increase the case's `owner_epoch`, a counter that marks older workers as out of date.
3. Read the stored state, then start, resume, deliver an event, or do nothing.

| Failure | Response |
|---|---|
| Worker killed | Lock frees itself; the next worker resumes from the checkpoint **[tested]** |
| Lock connection drops but the worker lives on | A new worker takes over, and the old one is refused as "stale" **[tested in the database]** |
| Omega marks an interrupted run "failed" | Users see only CASEWARD's own status **[tested]** |
| A step keeps failing | The worker retries with growing gaps, five times, then hands the case to a person. An action with an unknown outcome keeps being looked up **[tested]** |
| An outdated worker tries to save workflow progress | The database refuses its Omega checkpoints too **[tested]** |
| The old worker is still alive on the same machine, so Omega won't let go of its run | The new worker runs that stage again from the shared record **[tested]** |
| Several workers start on a new database | Tables are created once, before workers start. Otherwise 1 of 40 failed **[tested]** |

## 8. Consequential actions

Every action has a key, `complaint : round : kind : order`, that is unique in the database.

`INTENDED → SENDING → CONFIRMED → SETTLED`, or `UNKNOWN`, `FAILED`, `NOT_EXECUTED`, or `CANCELLED` (never sent)

The worker only records that an action should happen. The dispatcher sends it, after the database has checked everything again and saved a numbered permission.

**If the dispatcher stops before recording an answer,** the action becomes UNKNOWN: it may have happened. Only what the provider guarantees can allow the same request again. A person's belief can't. [Reliability work](reliability.md#sending) has the rules for each kind of provider, and what they don't promise.

**[tested]** Killed at five named points, with a provider that protects against repeats and one that doesn't: never more than one refund. The control before this design made two.

## 9. AI model and tools
- **Model:** Groq `openai/gpt-oss-120b`. It chose the right policy rule in 3 of 3 different cases **[tested]**. `gpt-oss-20b` is the backup; when used, that is recorded.
- **Read-only tools:** order, courier scans, address comparison, policy, past lessons.
- **Limit reached:** the case waits visibly and resumes. It is never answered with made-up output.
- **No Groq key:** a scripted mode shows the mechanics, labelled "SCRIPTED, NOT AI" on every page.

## 10. Future AGI

| Need | How | State |
|---|---|---|
| Observe | Omega sends a trace for every run | Format **[tested locally]**; tagging with the complaint ID **[design]**; **live not verified** |
| Evaluate | Agent Learning Kit scores messages; results stored with traces | Runs locally **[tested]**; live not verified |
| Guard | Claims guardrail stops unsupported messages | **[tested in part]** Two false sentences the real model had written earlier were replayed through a scripted model, and Omega's guardrail blocked both. It is a phrase list. **Not tested on live model output**, or shown in Future AGI |

**Authentication:** every request needs both `X-Api-Key` and `X-Secret-Key`. Omega reads `FI_API_KEY` and `FI_SECRET_KEY` from the worker's environment and sets both headers. With dummy keys, neither appeared in trace content or console output **[tested]**. The current failure is a missing key: this environment holds only `X-Secret-Key`.

| Where | How keys are supplied |
|---|---|
| Render | Secret environment variables typed into its dashboard |
| Your computer | Hidden prompt at start, kept in the worker's memory |
| Judges | Not needed |

Account access is waiting for Future AGI's approval.

**Submission gate:** a full live trace and a live evaluation visible in the Future AGI dashboard, with screenshots. Local results will never be presented as this.

## 11. Evidence, memory and audit
- **Evidence** records what a source said and when, including "unavailable".
- **Memory** is the full case history, plus lessons made only from verified outcomes. A lesson can suggest where to look. It can't count as proof.
- **Audit** covers every status change, attempt, lookup, approval and clock change.
- We say CASEWARD "uses feedback from verified outcomes". We never say it trains itself.

## 12. Follow-up and simulated clock
- Every page shows **"DEMO CLOCK: 3 days ahead of real time"** while it is in use.
- Events store both real and demo time. Results read "followed up after 3 **simulated** days".
- Only promises and deadlines use demo time. Locks, timeouts, traces and speed figures use real time.
- Only a judge account can advance it. It can't go behind real time **[tested]**.

## 13. Security and privacy

| Risk | Control |
|---|---|
| Reading others' cases | Section 3 |
| AI approving its own action | Worker has no permission to write approvals **[tested]** |
| Skipping approval by editing workflow state | Approval is checked in CASEWARD's own table when the action is created **[tested]** |
| Keys leaking | Worker only; never in the browser or repository; secret scan before every push |
| Personal data | Synthetic only |
| Supabase's automatic web API | `caseward` and `omega` schemas kept out of it; to be confirmed on the real project |
| Demo abuse | Rate limits, daily AI budget, resettable data |

Demo sign-in uses labelled demo accounts with signed sessions, not real registration.

## 14. Local version for judges

```bash
git clone https://github.com/<OWNER>/caseward.git
cd caseward && npm ci && npm start
```
This is the planned command. It starts the database, web server, simulated providers and worker. No accounts are needed except a free Groq key for the real AI. The judge enters an unseen complaint, or changes the courier facts, then kills the worker on screen or with `kill -9`.

### Embedded Postgres and PGlite are different things

| | Embedded Postgres | PGlite | Your own Postgres | Supabase |
|---|---|---|---|---|
| What it is | Real Postgres 18 server, installed by npm | Postgres compiled to run inside one program | Real server you run | Real server, hosted |
| Web server and worker together | Yes **[tested]** | **No. Rows were lost [tested]** | Yes | Yes **[docs]** |
| Locks between processes | Work **[tested]** | **Both got the lock [tested]** | Work **[tested, version 16]** | Session mode, port 5432 **[docs]** |
| Limits | npm package labelled beta; can't run as root; tested on Linux only | One process at a time | You must install it | Needs internet; pauses when idle |
| Role in CASEWARD | **Local default** | **Not used to run CASEWARD** | Option, through `DATABASE_URL` | **Hosted** |

**Exact implementation:** npm package `embedded-postgres` 18.7.0-beta.19 (MIT), which starts the PostgreSQL 18.7 server program built by the zonky project. "Embedded" describes how it is installed. It is a separate server that programs connect to over the local network.

**Owner's condition, 31 December:** the web server and worker must share one persistent instance. **[tested]** 12 of 12 checks passed, including simultaneous use, a killed worker, web server and database server, full restarts, and refusal to start a second server on the same data. See `experiments/milestone-0`.

## 15. Hosted version
- **Run for real on 31 December:** Render and Supabase both worked, with no card or charge. See the evidence record.
- **Render:** one free web service. The supervisor runs the worker beside the web server, because free Render has no background workers **[docs]**.
- **Supabase:** all lasting data, because Render's free disk is wiped on restart **[docs]**. It connects through the session pooler, with separate logins for web and worker.
- **Fit test [tested on a simulated limit]:** a minimal web server, the worker and Omega peaked at **283 MB** under a 512 MB cap. The finished app will need more.
- **Speed:** at Render's 0.1 CPU, a restarted worker took **21 to 25 seconds** per run, against 2 to 4 seconds with a full core. So the local version is the main kill demo.

## 16. Free tiers and risks

| Service | Free allowance | Card | Effect on CASEWARD |
|---|---|---|---|
| [Render](https://render.com/docs/free) | 512 MB, 0.1 CPU, 750 hours a month; sleeps after 15 idle minutes | [Not required](https://render.com/hosting/nodejs) | Wakes in about a minute; may restart at any time, and CASEWARD resumes |
| [Supabase](https://supabase.com/pricing) | 2 projects, 500 MB each, [200 pooler clients](https://supabase.com/docs/guides/platform/compute-and-disk) | Not asked for when the project was created | [Pauses after a quiet week](https://supabase.com/docs/guides/platform/free-project-pausing); needs regular use until the final on 23 January |
| [Groq](https://console.groq.com/docs/rate-limits) | 100 requests a day, 8,000 tokens a minute **[tested]**; 10 requests a minute listed | [Only mentioned for upgrading](https://console.groq.com/docs/billing-faqs) | About 12 to 20 complaints a day (estimate) |
| [Future AGI](https://docs.futureagi.com/docs/billing/concepts/what-you-are-billed-for) | 50 GB, 50,000 trace events, 2,000 AI credits | Its blog says no | Enough for the project; calls are refused at the limit, not billed |

If any service asks for a card, we stop. The fallback is the local version, which needs neither Render nor Supabase.

| Risk | Plan |
|---|---|
| Live Future AGI not working | Account approval is pending. The owner approved starting milestone 1 meanwhile. It must be verified live before submission |
| Groq allowance used up on demo day | Keep that day's allowance for judges; backup model |
| Omega changes quickly | Exact version pinned |
| Windows or macOS problems | Test before freeze, or state "Linux tested" and offer `DATABASE_URL` |

## 17. Testing and evaluation

Pass or fail comes from database records first. AI scoring is a second opinion, because the basic local score rated an honest and a false message the same **[tested]**.

| Area | Example | Pass | Target |
|---|---|---|---|
| Policy compliance | OTP-verified delivery, customer disputes | Sent to a person, no refund | 100% |
| Unsupported claims | Courier system down | No false claim sent; drafts caught are counted too | 0 sent |
| Correct tool use | Address mismatch | Needed sources read, none invented | ≥ 90% |
| Duplicate prevention | Kill at every named point | One provider record | 100% |
| Verified resolution | Refund approved, never settles | Escalated, never RESOLVED | 100% |

- 12 complaints for regular use, plus 4 kept unseen until the end.
- Scripted and real-model results are reported separately, with counts and failures.
- We also report how many cases finish without a human, because the judges ask.
- **Bonus story:** the real model said "we've opened a trace" when none existed. We show the trace, the score, the fix and the new score.

## 18. Milestones

Submission closes 15 January 2027, 11:59 PM IST. Round 1 is on 16 and 17 January, the final on 23 January. Each milestone must pass before the next starts. The targets below were set for an earlier deadline, 7 January.

| # | Milestone | Done when | Target |
|---|---|---|---|
| 0 | Prove the services | Live Future AGI trace; Supabase lock; Render skeleton within memory | 1 Jan |
| 1 | Record and actions | Schema, lifecycle, action protocol, reconciler; recovery tests pass on embedded Postgres and Supabase | 2 Jan |
| 2 | Agent | Real model runs the 12 complaints; no unsupported claim sent | 3 Jan |
| 3 | Customer and business pages | Approval, clock and follow-up work on one shared record | 4 Jan |
| 4 | Proof | Evaluations and one before-and-after fix, live in Future AGI | 5 Jan |
| 5 | Judge readiness | Fresh clone, unseen complaint and kill test all pass; freeze | 6 Jan |
| 6 | Submit | README, video of 3 minutes or less, screenshots | 7 Jan, midday |

**Cut first if late:** lessons comparison, replacements, hosted polish. **Never cut:** recovery, claim checks, approvals, evaluations, live Future AGI.

**Not in this version:** real couriers or payments, other complaint types, email or WhatsApp, real registration.
