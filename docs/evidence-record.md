# CASEWARD evidence record (Phases 3 and 4, milestone 0)

Milestone 1 has its own record: [milestone-1.md](milestone-1.md).

31 Dec 2026. Omega `@future-agi/omega-core` 1.17.2, Node 22.24.0, Linux. This replaces `phase-3-evidence.md`.

- **Scripted** means a fixed function stood in for the AI. These tests prove recovery, not intelligence.
- **Real** means Groq `openai/gpt-oss-120b`.
- All shops, couriers and refund providers were simulated.

## Corrections to the Phase 3 report
1. **PGlite.** I recommended it as the local database beside a separate worker process. That was wrong. Two processes opening the same PGlite folder both got the "exclusive" lock, and one process's five saved rows disappeared. The 4 of 4 PGlite result was real, but only one process was open at a time.
2. **Random kills.** The Phase 3 random tests recorded kill counts, not locations. I can't say where those kills landed. The Phase 4 random test records it.
3. **Double-refund test.** In Phase 3 the refund ledger was in the same database as Omega's state. Phase 4 puts it in a separate process, which is closer to a real provider.

## Phase 3 tests
| Test | Model | Exact interruption point | Result |
|---|---|---|---|
| A | Scripted | None | 1 refund, finished |
| B | Scripted | Inside `get_order`, call logged, result not returned to the model | Finished; investigation step ran again |
| C | Scripted | Inside the refund tool, before the ledger insert | Finished, 1 refund |
| D | Scripted | After the ledger insert, before the tool returned; our key on | Finished, 1 refund |
| E | Scripted | Same point; no key | Finished, **2 refunds** |
| F, G | Scripted | Inside `verify_settled`, resuming a waiting case | Taken over by a new process |
| Two containers | Scripted | Same as F for the kill test; no kill for the overlap test | Takeover worked. In the overlap every tool ran twice; with our lock, once |
| Random, plain Omega: 24 cases, 50 kills | Scripted | **Not recorded** | 24 of 24 had one refund; 22 of 24 finished |
| Random, our driver: 18 cases, 48 kills | Scripted | **Not recorded** | 18 of 18 finished, one refund each |
| PGlite: 4 cases, 16 kills | Scripted | **Not recorded** | 4 of 4 finished; one process at a time |
| Three different complaints | **Real** | None | Right policy rule in 3 of 3 |
| Killed investigation | **Real** | After the second tool ran, before its result reached the model | Finished; investigation started again |
| Customer messages, 5 runs | **Real** | None in 4 runs; the fifth is the killed case above | 4 of 5 made a false or unauthorised claim |

## Phase 4 tests (`experiments/recovery/`)
| Test | Model | Result |
|---|---|---|
| 20 cases, 21 kills at named points | Scripted | 20 of 20 as expected: 19 with exactly one refund, plus the control with two |
| 12 cases, 27 to 32 random kills, locations recorded | Scripted | 12 of 12 finished with one refund, in each of 3 runs of the corrected test |
| Killed in first investigation tool | **Real** | Finished, one refund |
| Killed after provider saved the refund, before any reply | **Real** | Found on recovery, not re-sent, one refund |
| Four workers starting on each of ten new databases | Scripted | 1 of 40 workers failed with "initialize failed". 0 of 40 when tables were created first |
| Two processes sharing one PGlite folder | None | Both got the lock; one process's rows were lost |
| Two processes on embedded Postgres 18 | None | Second process refused the lock while the first held it; lock freed after the first was killed; all rows kept |
| Future AGI keys passed through the process environment (dummy keys, local receiver) | Scripted | Both headers correct; neither key in trace content or console output |

The repeats are small. The real-model recovery tests ran once per point on the final code.

### Database rules and hosting fit
| Test | Result |
|---|---|
| Draft schema, 51 checks, Postgres 16.16 | 51 passed |
| Same, embedded Postgres 18.7 | 51 passed |
| Lock connection cut while the first worker lives | Second worker took over; the first was refused as stale |
| Web stand-in, simulated provider and Omega worker under 512 MB and 1 CPU | Peak 283 MB; worker runs took 3.9 s and 1.7 s |
| Same under 512 MB and 0.1 CPU | Peak 225 MB; worker runs took 24.6 s and 21.2 s; slowest page 0.8 s |

The limits imitate Render's free server on this machine. This was not run on Render, and the scripted model was used.

## Milestone 0 (`experiments/milestone-0/`), scripted model
| Test | Result |
|---|---|
| Web server and worker on one embedded PostgreSQL 18.7 instance | 12 of 12 checks passed |
| Database server killed while saving | 1,743 confirmed saves, 1,743 found after restart |
| Hosted probe run locally, with a local stand-in for Future AGI | All service checks passed; a wrong key was correctly reported as HTTP 401 |
| Probe under 512 MB and 0.1 CPU | Finished in 79 s; peak 288 MB, adding up its processes |
| Supabase project created | Free plan, Singapore, no charge; PostgreSQL 17.12. Creating limited logins and taking a session lock worked from its SQL tool. Later reached from Render, below |
| **Live run on Render and Supabase**, 31 Dec 08:29 UTC | Verified connection, separate limited logins and the session lock all passed. Worker killed after 25.1 s; a new worker finished in 23.1 s with one refund step. 303 MB adding up processes, 176 MB measured by the container. No card or charge |
| **Live Future AGI** | **Not verified.** No account keys yet, so nothing was sent |

## Failures along the way
| What failed | Cause | Outcome |
|---|---|---|
| `before-intent` was not reached in the first run | Most likely the table-creation race above; that run did not save the error | Tables are now created once, before workers start |
| 7 of 12 random cases marked unexpected | My check read printed output, and could announce settlement before a refund existed | Check now reads recorded evidence |
| Real-model run, 2 of 2 not finished | My simulated provider reused reference numbers, and the unique rule rejected them | Fixed. **It exposed a design gap:** an error after a refund can leave a case stuck as "failed", so the design now has a reconciler |
| Schema's first run, 1 of 44 checks failed | My expected count was wrong. Reviewing it, I found real gaps, including a reopened case closing on old proof | Gaps fixed, tests added |
| First version of the probe used 608 MB, over Render's limit | The supervisor loaded Omega just to create tables | Moved to a short-lived process |
| Probe failed when two copies shared one database server | Each start resets the shared logins' passwords | One copy per database; the application will use fixed secrets |

## Not verified
- Live delivery to Future AGI: HTTP 401, because only one of the two keys is stored.
- macOS and Windows.

The stale-worker rule inside a running Omega workflow, and the safety net for stuck cases, were open here. Milestone 1 built and tested both.
