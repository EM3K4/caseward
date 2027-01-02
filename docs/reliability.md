# Reliability work

Milestone 1 stays open until all of this is built and tested, including on the hosted services.

| Stage | What it adds | State |
|---|---|---|
| R1 | Automatic supervision and recovery of the worker | **Accepted for recovery and supervision only.** On `main`, and run on the hosted services. It doesn't make sending safe |
| R2 and R3, together | Only a dispatcher can send refunds. Unclear outcomes stay UNKNOWN until proven | **Open.** Built on the branch `r2-r3-dispatch`, and tested locally and on the hosted services. Not merged. Final acceptance waits for R4 |
| R4 | Tests that attack the finished system, and final checks | **In progress**, on the branch `r4-verification`, which adds tests only. It found two faults, both fixed here. A record found by asking the provider was accepted by its key alone. And with more than 20 cases due at once, some were never looked at, so an approved refund could wait for ever (`tests/fairness.test.ts`). The second is still on `main` |

## Known faults

Found on 31 December by testing commit `518ca15`. All money is simulated. "Built" means it passes local tests. R4 decides which are closed.

| # | Fault | Fixed by |
|---|---|---|
| F1 | Rare timing can make two refunds, if the provider ignores repeat requests | R2 and R3: built |
| F2 | A worker that lost its case can still send a request | R2 and R3: built |
| F3 | The worker's database login can record a refund that never happened | R2 and R3: built |
| F4 | A refund can be sent while a person is handling the case | R2 and R3: built |
| F5 | A stuck worker blocks its case for as long as it stays alive | R1: built |
| F6 | A case that keeps crashing the worker never reaches a person | R1: built |
| F7 | A worker keeps running after its parent program stops | R1: built |
| F8 | A hung worker ignores a normal stop request | R1: built |
| F9 | Some provider replies make Node send the same refund request twice | R2 and R3: built |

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
| A stale worker can't **dispatch** one | Not part of R1. Built in R2 and R3, below |
| The earlier tests pass | Shown locally |
| Memory stays within the free host's limit | Shown locally, and on the host: 440 of 512 MB at most |

### Known limits

- Replacing a worker takes about 45 s on a tenth of a processor, almost all of it loading Omega. On an ordinary computer it takes about 3 s.
- A free host that is asleep does no work.
- The simulated provider isn't supervised. If it stops, restart CASEWARD.
- Finding leftover workers is tested on Linux only. There is untested code for macOS and Windows.

Tests: `watch`, `supervisor`, `takeover` and `protection` in `tests/`. Most use shorter limits in the same order. `watch.test.ts` checks the real ones.

## Sending

**Where the authority to send lives:** in one database function, `begin_send`, in `src/db/upgrades/004-dispatch.sql`. It gives one numbered permission for one exact request, and saves it before anything is sent. Nothing else can give one. Only the **dispatcher** can ask, and only while its program leads. Each permission belongs to the one dispatcher that received it, and only that one can say what became of it.

| Part | Can | Can't |
|---|---|---|
| Worker | Record that an approved action should happen | Send it, get a permission, hold the provider's token, or record what became of it |
| Manager | Approve, and record what the provider told them | Make CASEWARD send again |
| Dispatcher, in the parent | Use a permission for that one request, then record the answer | Read a table, choose an amount, or approve |
| Dispatcher that was replaced | Hand in what it heard about the one permission it was given, as evidence | Get a permission, send, or change a refund, an order or a case |

**Before each permission**, in the same transaction, the database checks again: who leads, who holds the action, the stage of the case, the evidence version, the policy copy, the exact request, the approval and the approver's authority, and every earlier permission for that order.

**What the record says:** `INTENDED` (ready, nothing left), `SENDING` (permission saved, so it may have left), then `CONFIRMED`, `SETTLED`, `FAILED` (clearly refused), `UNKNOWN`, `NOT_EXECUTED` (the provider told a manager that it didn't happen) or `CANCELLED` (never sent).

### When the outcome is unclear

A timeout, a dropped line, an unexpected answer or a crash after permission all become `UNKNOWN`. What happens next depends on what the provider guarantees:

| Provider | CASEWARD does |
|---|---|
| Protects against repeats, and can be asked | Asks. If it has no record, sends the same request again with the same key, while the protection lasts |
| Protects against repeats only | Sends the same request again with the same key, while the protection lasts |
| Can only be asked | Keeps asking, and never sends again. "Not found" doesn't prove that the request can't still arrive |
| Neither | Never sends again. A person is told at once |

- Nothing is sent again while a person has the case, or after new evidence.
- **Without repeat protection, CASEWARD makes one request for each order, ever.** The one exception is a request that its own sender saw never leave, for example because the connection was refused.
- A manager settles an `UNKNOWN` by recording what the provider said, who said it, when, and its reference. That never lets CASEWARD send again for the order. If the provider had no record of it, CASEWARD's own request may still go through. So the business must check the provider's records again before paying another way, and say when it checked.
- A manager can correct that record with something newer, for example that the refund did go through after all.
- If the provider's own record later shows the refund, that record wins. It must be for the same key, order, amount and kind of action. Anything else settles nothing.

### When the provider refuses

- The customer is told that the provider refused the request, that no refund was completed through it, that they needn't ask again, and that the business now decides what happens next. The case stays open, with a person.
- CASEWARD sends nothing more by itself. Another attempt needs a new approval by a manager, and a provider with repeat protection.
- Only a clear no to that request counts. Any other error, timeout or odd answer stays uncertain. So does a refused repeat of a request that was itself unclear, because the first one may have gone through.

### A real provider

None is connected. The database refuses to add one unless both of these are recorded:

1. **It protects against repeats:** it treats the same identifier as the same request, for a stated time. Being able to ask isn't enough, because asking finds a second refund only after the money has moved. Asking as well is strongly preferred.
2. **Someone tried that out**, and wrote down how: the same request twice, several at once, and again after a lost reply. `tests/repeats.test.ts` has this trial. Both simulated kinds without repeat protection fail it.

A real provider can't come in as a simulated one. The database accepts "simulated" only together with that name, and CASEWARD won't start if a provider with that name has an address outside this machine. A provider that the database doesn't know gets no requests.

CASEWARD's half is tested too: every retry carries the same identifier and the same request, whichever dispatcher sends it, and nobody can change them in between.

### When the answer comes too late

A dispatcher can freeze with a permission in its hand, be replaced, wake up, and use it. The refund happens, but that dispatcher may no longer change the record. Its answer isn't lost:

1. It calls one database function, `hand_in_late`. That checks the permission, the dispatcher, the exact request, and that it no longer leads.
2. The answer is kept as evidence, once, with the time it was given, the time it arrived and what the record said then. What a manager recorded before stays as it was.
3. The worker that has the case now tells the business and the customer what it means: accepted after all, two reports that disagree, or a possible double payment.

If every request made for an action is accounted for, nobody says "it may still go through" any more. That takes the word of the one dispatcher that held each request: either it never sent it, or the provider clearly refused it. The customer and the business are told which. If a single request is unaccounted for, the case stays uncertain. What may be sent doesn't change either way, and the business must still look again before it pays another way.

**This never makes anything sendable.** The function writes one line of evidence and one line of history. It changes no refund, permission, order or case status. If the evidence changes what people should believe, decisions made without it must be made again.

**While a refund may still go through, nobody is told that it didn't happen.** Messages say what the provider reported and when. `viewCase` marks the case as uncertain, and shows the business a warning before it pays another way.

### What this doesn't promise

- **Not "exactly once".** It promises at most one request without repeat protection, and repeats under one key with it. Whether one key means one refund is the provider's guarantee.
- **Something on the network may repeat a request.** CASEWARD sends one, and can't see a second. Only a provider with repeat protection still makes one refund. Being able to ask afterwards doesn't prevent this.
- **One narrow gap remains.** A dispatcher frozen between its last check and its first byte can still send after it has lost the lead. It is the one request it had permission for. The database has already counted it, so no second one can follow. A test shows this.
- **If that dispatcher dies before it can hand in its answer, nobody hears it.** The case stays uncertain, and the messages say so. Being able to ask the provider narrows this, which is why it is strongly preferred.
- If a dispatcher stops between permission and sending, nothing was sent, but CASEWARD can't know that. Without repeat protection, a person must then find out.
- The worker still reads the order and courier records, so a misbehaving worker could write down a wrong reading. It can't invent the payment provider's answer, and a refund still needs a manager.
- The guarantees of each provider, and the note that they were tried out, are typed in by us. The database insists on them, but can't tell whether they are true. A wrong entry would make these rules wrong. Only a simulated provider exists.
- Someone with full access to the database server can switch the rules off.

### R2 and R3 acceptance

Four separate results, because one can hold while another fails. R4 checks each again.

| Result | What was tested | State |
|---|---|---|
| **Database:** only the right login, at the right time, can change what the record says about an action | Direct attempts from every login, and by hand as the owner; altered amount, policy, currency and approval; old dispatchers' late answers | Shown locally |
| **Dispatch:** no more requests leave than allowed | Three dispatchers at once; kills at five points; an old dispatcher waking up; redirects and dropped lines; refused connections | Shown locally |
| **Provider:** no more refunds are made than requested | Every test above counts requests and refunds in the provider's own books, which survive restarts | Shown locally, with a simulated provider |
| **Record:** it matches what happened, or says that it is uncertain | Late answers of every kind, before and after a manager has recorded something; from strangers; twice; a dispatcher that dies first | Shown locally |

Tests: `late-sender`, `late-answer`, `dispatch`, `providers`, `repeats` and `refused` in `tests/`. `late-sender` is the original fault. Before the fix it ended with 2 requests and 2 refunds. Now it ends with at most 1 of each.

## Database upgrades

- Version 1 is `src/db/schema.sql`. Each later version is one numbered file in `src/db/upgrades/`. Released files are never edited.
- A new database gets version 1 and then every upgrade, so new and upgraded databases match.
- All pending upgrades happen in one transaction. If one fails, none is applied.
- An upgrade waits at most 10 seconds for a table that something else is using, then gives up safely.
- An older program refuses a newer database. The database also checks the version each time a worker takes a case and each time a parent renews its lead, and every upgrade ends existing ownership. So an older program that is still running stops working and changes nothing.

Tests: `tests/upgrades.test.ts`.
