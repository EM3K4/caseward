# Milestone 1: the shared record, safe actions and recovery

31 December 2026. Omega 1.17.2, Node 22.24.0, Linux.

**Status: still open.** All tests below passed, but a later review found faults they didn't cover. See [Reliability work](reliability.md).

**The investigator in this milestone is a fixed script, not AI.** These results are about safety and recovery. They say nothing about how well an AI agent works. The shops, the courier and the refund provider are simulated. Future AGI is not connected.

## What was built
- One complaint record in Postgres, with 12 stages. The database refuses a stage that isn't justified.
- A worker that investigates, applies the policy, acts once, checks the outcome and follows up.
- A simulated courier and payment provider, running as its own process with its own ledger.
- Functions for what signed-in people can do. There are no pages yet.

## The owner's four additions

| Requirement | How it works | Tested by |
|---|---|---|
| New evidence cancels an approval | Each proposal is tied to the evidence it was based on. The database checks this when the approval is given, when the action is prepared, and as it is marked for sending | Evidence after approval; evidence one moment before sending; 25 races between evidence and sending; approving an outdated request |
| Only managers approve refunds | Business users are staff or managers. The database checks authority when they decide and again before sending | Staff, another business's manager, the customer and the judge each refused; staff using a manager's name; a manager who loses authority after approving |
| Business doesn't respond | A reminder clock starts whenever a case waits on the business. Reminder, then escalation to managers, with the customer told each time | Silence for 25 and 73 simulated hours; a ten-day jump; no refund sent in either |
| Policy saved per case | The policy's version, full contents and a fingerprint are copied when the complaint opens. The copy can't be edited | A looser policy published while a case is open; editing and deleting the copy |

**What the database enforces, and what depends on the worker.** The web and worker logins can't change these rules, so a faulty worker can't get around them. The tests also try many of them with the owner's login, and they are refused. The owner could still remove a rule on purpose, so neither program is given that login.

| Requirement | Database | Worker |
|---|---|---|
| New evidence cancels an approval | Refuses the approval, the action and the sending | Takes the case back to investigation and explains why |
| Only managers approve refunds | Refuses anyone else, checks again before sending, and the worker's login can't approve at all | Hands the case to a person if authority was lost |
| Business doesn't respond | Starts the clock whenever a case waits on the business, and records who it is waiting on | **Sends the reminders and escalates. If no worker runs, none are sent.** They go out when a worker returns |
| Policy saved per case | Makes the copy when the complaint opens, refuses changes, and uses it to decide whether an action needs approval | Reads the copy when choosing what to propose |

A business policy can allow small refunds without approval, up to a limit the business sets. Only a manager can publish a policy.

## Results

| Where | Passed | Failed | Skipped |
|---|---|---|---|
| Embedded PostgreSQL 18.7, fresh clone from GitHub, `npm ci` then `npm test` | 126 | 0 | 0 |
| PostgreSQL 16, run in five parts | 126 | 0 | 0 |
| Supabase (PostgreSQL 17.12) and Render, free plans | 124 | 0 | 2 |

**All three ran on the same commit, `cf32168c7b1f7eb9ad5187bc3338a21630300078`.** Commits after it change only documents. To check: `git diff --stat cf32168 HEAD`.

The 126 tests are 73 database rules and one setup check, 26 journeys, 20 recovery tests, 5 tests with two workers at once and one random-kill test.

**The hosted run.** 31 December, 11:46 to 12:21 UTC, Render deploy `dep-dcr40nks728c73f0c5p0`.

| Test file | Passed | Failed | Skipped |
|---|---|---|---|
| Database rules | 73 | 0 | 1 |
| Journeys | 26 | 0 | 0 |
| Recovery | 19 | 0 | 1 |
| Two workers, and cut-off workers | 5 | 0 | 0 |
| Random kills | 1 | 0 | 0 |

- **Memory on Render: 388 of 512 MB at the highest**, read from the server's own peak counter, which catches short spikes. Render's samples, taken every 30 seconds, reached 377 MB. Render recorded no failure or restart during the run.
- In the 25 races between evidence and sending, 21 refunds were sent before the evidence arrived and 4 were stopped by it. None did both.
- The hosted random test uses 4 cases and 12 kills, because each restart is slow there. Six kills came before the worker reached a named point, and six fell across four later points.

**What kind of evidence this is**

| Kind | Status |
|---|---|
| Local, scripted investigator | 126 of 126 |
| Hosted on Render and Supabase, scripted investigator | 124 of 126, 2 skipped |
| Real AI model in this version | **None.** A few earlier experiments used one, before this code existed: [evidence-record.md](evidence-record.md) |
| Live Future AGI | **None.** Account approval is pending |

**Recovery.** Real worker processes were stopped with `SIGKILL` at ten named points, including after the refund happened but before CASEWARD knew. Each case ended with one refund in the provider's ledger and one completion message. In the random test, 12 cases were killed three times each and all ended with one refund. In the fresh-clone run above, 21 of the 36 kills came before the worker reached a named point. The other 15 fell across four later points.

**An old worker that is cut off but still running.** Four tests drop only the connection that holds the worker's claim on the case. Its process and other connections stay alive. A second worker takes the case and finishes the stage. The first then carries on, and can't add anything to the record or to Omega's checkpoints. This is tested before sending a refund and during an investigation, with the old worker on the same machine and appearing to be on another one, because Omega treats those two differently. Two things are imitated: the old worker is held at a chosen point by the test, not frozen by the operating system, and the "other machine" is a changed computer name.

**Skipped on the hosted service.** Two tests need a database administrator, which Supabase doesn't provide. Both run locally.
- *Database closed to everyone for two seconds.* On the hosted service, another test cuts every worker connection again and again for two seconds in the middle of a refund. It isn't identical: new connections are cut, not refused.
- *Setting up twice leaves the logins alone.* It reads stored passwords, which needs an administrator. The hosted run covers it indirectly: it sets up once per test file, and the logins stopped working when setup changed them.

**Do the tests notice a missing protection?** I removed six protections, one at a time, in a separate copy. Tests failed every time. This was on PostgreSQL 16, at the commit above.

| Protection removed | Tests that failed |
|---|---|
| Evidence check before sending | 3 |
| Managers only | 5 |
| Saved policy copy | 7 |
| Chasing the business | 2 |
| Refusing outdated workers | 8 |
| Looking before sending again | 4 |

## Problems found while testing

| Problem | Cause | Outcome |
|---|---|---|
| A new worker couldn't continue a case | If the old worker is still alive on the same machine, Omega won't let go of its run | **A real fault, fixed.** The new worker runs that stage again from the shared record |
| The first random-kill test proved almost nothing | All 36 kills landed while the worker was starting up. I only saw it because the test records where kills land | Kills now start once the worker is running, and the test fails if they all land in one place |
| On Supabase, CASEWARD's own logins were refused after a restart | Each start set their passwords again. Supabase's connection pooler then refused them until its saved copy expired | **A real fault, fixed.** Only the hosted run could show it. Passwords are now set only when a login doesn't work |
| The evidence race test failed on Render | On a slow server every race ended the same way, and the test requires both | Timings now suit the server's speed |
| A brief network drop could stop the worker | If a database connection dropped while the worker held it between two queries, nothing handled the error and the process ended. The record stayed intact, but nothing restarted the worker | **A real fault, fixed.** Found while adding a hosted version of the database cut-off test: 5 of about 28 runs crashed before the fix, none of 24 after |
| Render stopped two hosted runs for using more than 512 MB | Loading Omega takes over 100 MB in every process, and the test program and the database setup loaded it too. My first fix, a Node memory setting, passed a local check that was too easy: it left out the supervising programs' real size | The setting stays (`--optimize-for-size`, 296 to 177 MB for a loaded worker). Database setup now loads Omega in a short-lived process, and the two-worker tests no longer load it in the test program. A closer local rehearsal peaked at 353 MB, and the hosted run at 388 MB |
| The random-kill test failed a slow local rehearsal | It killed workers within a fixed two seconds. On a slow machine all the kills landed at the start, and the test refuses to pass when that happens. Every case still had one refund | Kills are now spread over the measured length of a run |
| One hosted run failed at the start | Render kept the old copy running during the switch, and both used the same test record | Only one hosted check can run at a time |
| A recovery test failed once in a full run | Most likely timing in the test: straight after a kill, PostgreSQL still held the dead worker's claim in 34 of 900 tries, for up to 7 ms. I couldn't make the same test fail again in 28 tries | The test now waits for the claim to clear, as a real worker does |
| Several tests failed or hung at first | Mistakes in the tests, not in CASEWARD: too few database connections, missing courier data, wrong expected codes | Corrected |

## Limits
1. **No AI, pages, voice or live Future AGI.** These are later milestones.
2. **Sending can't be recalled.** Evidence that arrives after a refund is marked for sending doesn't stop it. Managers are told, and it is in the audit trail.
3. **The no-duplicate promise partly relied on the provider.** *(True when this was written. [Sending](reliability.md#sending) describes what replaced it.)* If a worker freezes just before sending and wakes after another has taken over, both may send. The provider's repeat protection then keeps it to one refund. For a provider without that protection, CASEWARD never sends again on a guess and a manager decides, but it can't stop a frozen worker that wakes at that moment.
4. **Escalation stops at the business's managers.** There is nobody above them in this version, and nobody is emailed. Messages are saved on the record.
5. **New evidence restarts the reminder clock,** because the business gets a new request. A customer who keeps adding evidence can also keep delaying a decision. There is no limit yet.
6. **A deactivated business user loses access at once. A deactivated customer can still see their own case.**
7. **Remedies are for the full order amount.** One refund or replacement per order. After that, a person handles anything more outside CASEWARD.
8. **Memory is tight on the free hosted plan.** The hosted tests peaked at 388 of 512 MB, with up to two workers. Each worker takes about 150 MB before any real AI work. Plan for one worker there. The web pages must not load Omega.
9. **Nothing restarts a stopped worker yet.** The tests start the replacement themselves. The hosted version needs a small supervisor, as milestone 0 had.
10. **Tested on Linux only.**
