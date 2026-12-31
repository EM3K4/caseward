# CASEWARD milestone 0: prove the services

Test code, not the CASEWARD application. All shop, courier and refund data is simulated, and the AI is a fixed script.

## 1. One shared local database (no accounts)
```bash
cd experiments/milestone-0
npm ci
npm run prove:shared-db     # 12 checks, about 20 s
npm run probe:local         # the hosted probe, with a LOCAL stand-in for Future AGI
```
The database is PostgreSQL 18.7, a normal server program installed by the npm package `embedded-postgres` 18.7.0-beta.19. It listens only on this computer. The web server and worker are separate programs that both connect to it. It is not PGlite.

`probe:local` says nothing about the live Future AGI service.

## 2. Hosted probe (Render, Supabase and live Future AGI)
**Stop and report it if any service asks for a payment card or an upgrade.**

1. **Supabase:** create a free project. Under Connect, copy the **Session pooler** address (port 5432). Supabase's public certificate is already included here.
2. **Render:** New, then Blueprint, then choose this repository. Check that the plan says **Free**.
3. Type these into Render's form. Never put them in a file, chat or commit:

| Name | Value |
|---|---|
| `DATABASE_URL` | Session pooler address with your database password |
| `FI_API_KEY` | Future AGI API key |
| `FI_SECRET_KEY` | Future AGI secret key |

4. Open the Render address. The page is read-only. The probe takes one to two minutes on a free server.

Milestone 0 passes when every line says PASS **and** the project `caseward-milestone-0` shows two or more traces in the Future AGI dashboard.

## What the probe checks
Database connection with a verified certificate, separate logins for web and worker, session locks, live trace accepted and read back, a worker killed and replaced without a second refund, and peak memory.

It creates only the schemas `m0` and `m0_omega` and two logins starting `caseward_m0_`. Each start resets those logins' passwords, so run one copy per database.
