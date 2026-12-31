# Reliability work

Milestone 1 stays open until all of this is built and tested, including on the hosted services.

| Stage | What it adds | State |
|---|---|---|
| R1 | Automatic supervision and recovery of the worker | **Started.** Database upgrades are built. Supervision is not |
| R2 and R3, together | Only a dispatcher can send refunds. Unclear outcomes stay UNKNOWN until proven | Not started |
| R4 | Tests that attack the finished system, and final checks | Not started |

## Known faults

Found on 31 December by testing commit `518ca15`. All money is simulated. **None is fixed yet.**

| # | Fault | Fixed by |
|---|---|---|
| F1 | Rare timing can make two refunds, if the provider ignores repeat requests | R2 and R3 |
| F2 | A worker that lost its case can still send a request | R2 and R3 |
| F3 | The worker's database login can record a refund that never happened | R2 and R3 |
| F4 | A refund can be sent while a person is handling the case | R2 and R3 |
| F5 | A stuck worker blocks its case for as long as it stays alive | R1 |
| F6 | A case that keeps crashing the worker never reaches a person | R1 |
| F7 | A worker keeps running after its parent program stops | R1 |
| F8 | A hung worker ignores a normal stop request | R1 |
| F9 | Some provider replies make Node send the same refund request twice | R2 and R3 |

## Database upgrades

- Version 1 is `src/db/schema.sql`. Each later version is one numbered file in `src/db/upgrades/`. Released files are never edited.
- A new database gets version 1 and then every upgrade, so new and upgraded databases match.
- All pending upgrades happen in one transaction. If one fails, none is applied.
- An upgrade waits at most 10 seconds for a table that something else is using, then gives up safely.
- An older program refuses a newer database when it prepares it. A worker that is already running doesn't check the version yet. That comes with supervision.

Tests: `tests/upgrades.test.ts`.
