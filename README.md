# CASEWARD

Follows a customer complaint until the promise is kept. A conversation ending doesn't mean a complaint is resolved.

**Status: milestone 1 of 6, waiting for the owner's review.** The shared record, complaint stages, safe actions and worker recovery are built and tested, for one kind of complaint: a parcel marked delivered that never arrived.

**Not built yet:** the AI agent (a fixed script stands in for it), the customer and business pages, voice, and the live Future AGI connection. All businesses, orders, couriers and refunds here are simulated.

Built for Future AGI Hacks: Problem Statement 04 (Customer Support and Experience), Track 01 (Best Agent for a Real Job).

## Run the tests

You need Node 22.18 or newer on Linux, and an ordinary user account (not root). No accounts or keys.

```bash
git clone https://github.com/EM3K4/caseward.git
cd caseward && npm ci && npm test
```

This starts a temporary PostgreSQL 18 server, runs everything in one to two minutes, and removes the server. To use your own test server instead, set `TEST_DATABASE_URL` to a login that can create databases and roles.

## Where things are

| Folder | What it holds |
|---|---|
| `src/db/schema.sql` | The shared record and the rules the database enforces |
| `src/case/` | The worker: investigation, actions, reminders, recovery |
| `src/record/` | What signed-in people can do |
| `src/providers/` | The simulated courier and payment provider |
| `tests/` | Rules, whole journeys, and real processes killed at chosen moments |
| `experiments/` | Earlier experiments, kept as evidence |

- [Architecture](docs/architecture.md)
- [Milestone 1: what was built, test results and limits](docs/milestone-1.md)
- [Earlier evidence](docs/evidence-record.md)
