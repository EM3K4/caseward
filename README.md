# CASEWARD

Follows a customer complaint until the promise is kept. A conversation ending doesn't mean a complaint is resolved.

**Status: milestone 1 of 6, still open.** The shared record, complaint stages, actions and worker recovery are built and tested, for one kind of complaint: a parcel marked delivered that never arrived.

**Known faults, being fixed.** A later review showed that rare timing could make two refunds if the provider ignores repeat requests, and that a stuck worker wasn't replaced automatically. Automatic replacement is done. The refund fix is built and tested locally, and not yet checked on the hosted services. See [Reliability work](docs/reliability.md).

**Not built yet:** the AI agent (a fixed script stands in for it), the customer and business pages, voice, and the live Future AGI connection. All businesses, orders, couriers and refunds here are simulated.

Built for Future AGI Hacks: Problem Statement 04 (Customer Support and Experience), Track 01 (Best Agent for a Real Job).

## Run the tests

You need Node 22.18 or newer on Linux, and an ordinary user account (not root). No accounts or keys.

```bash
git clone https://github.com/EM3K4/caseward.git
cd caseward && npm ci && npm test
```

This starts a temporary PostgreSQL 18 server, runs everything in about three minutes, and removes the server. `npm start` starts the program itself with a local database and simulated providers. It has no pages yet, only `/health`.

To use your own test server instead, set `TEST_DATABASE_URL` to a login that can create databases and roles.

## Where things are

| Folder | What it holds |
|---|---|
| `src/db/schema.sql` | The shared record and the rules the database enforces, version 1 |
| `src/db/upgrades/` | Numbered upgrades that bring an existing database up to date |
| `src/case/` | The worker: investigation, decisions, reminders, recovery |
| `src/dispatch/` | The only part that can send a refund |
| `src/run/` | The program itself: starts the worker, watches it, and replaces it |
| `src/record/` | What signed-in people can do |
| `src/providers/` | The simulated courier and payment provider |
| `tests/` | Rules, whole journeys, and real processes killed at chosen moments |
| `experiments/` | Earlier experiments, kept as evidence |

- [Architecture](docs/architecture.md)
- [Milestone 1: what was built, test results and limits](docs/milestone-1.md)
- [Reliability work: known faults and progress](docs/reliability.md)
- [Earlier evidence](docs/evidence-record.md)
