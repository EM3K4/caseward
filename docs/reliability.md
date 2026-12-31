# Reliability work

Milestone 1 stays open until all of this is built and tested, including on the hosted services.

| Stage | What it adds | State |
|---|---|---|
| R1 | Automatic supervision and recovery of the worker | **Open.** Built and tested locally on the branch `r1-supervisor`. Not run on the hosted services, and one acceptance item can't be met before R2 and R3 |
| R2 and R3, together | Only a dispatcher can send refunds. Unclear outcomes stay UNKNOWN until proven | Not started |
| R4 | Tests that attack the finished system, and final checks | Not started |

## Known faults

Found on 31 December by testing commit `518ca15`. All money is simulated. **None is closed yet.** "Built" means it passes local tests on the branch `r1-supervisor`; it closes when R1 does.

| # | Fault | Fixed by |
|---|---|---|
| F1 | Rare timing can make two refunds, if the provider ignores repeat requests | R2 and R3 |
| F2 | A worker that lost its case can still send a request | R2 and R3 |
| F3 | The worker's database login can record a refund that never happened | R2 and R3 |
| F4 | A refund can be sent while a person is handling the case | R2 and R3 |
| F5 | A stuck worker blocks its case for as long as it stays alive | R1: built |
| F6 | A case that keeps crashing the worker never reaches a person | R1: built |
| F7 | A worker keeps running after its parent program stops | R1: built |
| F8 | A hung worker ignores a normal stop request | R1: built |
| F9 | Some provider replies make Node send the same refund request twice | R2 and R3 |

## Supervision

`npm start` runs two processes. The **parent** serves the health page and supervises. The **worker** loads Omega and does the work. The parent never loads Omega and never works on a case.

| Rule | Limit |
|---|---|
| Start up, once, from process start to first heartbeat | 120 s, never extended |
| Heartbeat, and silence before a worker counts as unresponsive | every 10 s, 30 s |
| One case without lasting progress | 120 s |
| Courier request; one database operation | 15 s; 10 s |
| Leading, and owning a case: how long, and how often renewed | 30 s, 10 s |
| Between asking a worker to stop and forcing it | 5 s |
| Waits after a failed step | 5, 15, 30, 60 s, plus up to 20% |
| Waits before replacing a worker that keeps failing | 1, 2, 4 … 60 s, plus up to 20% |

All of them are in `src/run/limits.ts`.

- **A heartbeat isn't progress.** Progress means something new was saved on a case. Retries, notes and repeated looks don't count.
- **The old worker must have ended first.** The parent waits for that exact process to exit before it starts another. A new parent also looks for workers left on the same machine and ends them.
- **An expired lease proves nothing about a process.** A worker on another machine can't be checked. The database refuses its writes instead, through ownership numbers that only go up.
- **One parent leads.** Others stand by. A parent that can't renew its lead stops its worker 5 s before the lead runs out.
- **Before any work starts**, a new leader shuts out every earlier worker and frees its cases. Each case then continues from the shared record. If Omega's saved workflow disagrees with the record, the record decides.
- **A case that breaks five workers in a row** at the same stage goes to a person.
- **The health page** says only whether the parent can serve. A waiting complaint or a hung worker never makes it fail.
- **The worker can't rob its parent.** Two Node settings stop it reading the parent's memory or logins, starting programs, writing files or switching on a debugger. They are a second line of defence, not a sandbox.

### R1 acceptance

| Item | State |
|---|---|
| Replacement is automatic when safe | Shown locally |
| Stalls are noticed even when heartbeats continue | Shown locally |
| Only the current owner can change the record | Shown locally |
| No replacement while the old worker lives | Shown locally, on one machine. Across machines the database shuts the old one out instead |
| A new parent puts the record in order before work starts | Shown locally |
| A stale worker can't **create** a consequential action | Shown locally |
| A stale worker can't **dispatch** one | **Not met.** Needs R2 and R3 |
| The earlier tests pass | Shown locally |
| Memory stays within the free host's limit | Shown locally with that limit imposed. Not measured on the host |

### Known limits

- Replacing a worker takes about 45 s on a tenth of a processor, almost all of it loading Omega. On an ordinary computer it takes about 3 s.
- A free host that is asleep does no work.
- The simulated provider isn't supervised. If it stops, restart CASEWARD.
- Finding leftover workers is tested on Linux only. There is untested code for macOS and Windows.

Tests: `watch`, `supervisor`, `takeover` and `protection` in `tests/`. Most use shorter limits in the same order. `watch.test.ts` checks the real ones.

## Database upgrades

- Version 1 is `src/db/schema.sql`. Each later version is one numbered file in `src/db/upgrades/`. Released files are never edited.
- A new database gets version 1 and then every upgrade, so new and upgraded databases match.
- All pending upgrades happen in one transaction. If one fails, none is applied.
- An upgrade waits at most 10 seconds for a table that something else is using, then gives up safely.
- An older program refuses a newer database. The database also checks the version each time a worker takes a case and each time a parent renews its lead, and every upgrade ends existing ownership. So an older program that is still running stops working and changes nothing.

Tests: `tests/upgrades.test.ts`.
