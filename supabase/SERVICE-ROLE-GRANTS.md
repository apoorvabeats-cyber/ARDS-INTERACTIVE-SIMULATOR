# service_role least-privilege grants (prepared 8 Dec 2026; NOT applied anywhere)

## The problem found
The payment, trial and admin SQL functions are `SECURITY INVOKER`, so they run with the server key's own table privileges, and the Edge Functions also read and write tables directly as `service_role`.
Production's default privileges (read from `pg_default_acl` and `relacl`) give `service_role` on every new `public` table only **TRUNCATE, REFERENCES, TRIGGER, MAINTAIN** and nothing on new sequences. The chain `prod_01..prod_11` assumed Supabase's historic defaults (everything granted) and grants `service_role` nothing, so on production the server key has **no SELECT, INSERT or UPDATE on any new table**. Every earlier test connected as the database owner (a superuser), and staging has the historic defaults, so neither showed it.
A second finding: `ccu_mandate_report` reads `auth.users`, where `service_role` has no privilege on production **or** staging.

## What is prepared (four files in `supabase/sql/`)
| file | effect |
|---|---|
| `ccu-service-role-grants.sql` | per table, `revoke all ... from service_role`, then exactly the privileges in the matrix in its header (24 tables, 1 view; none on sequences; `ccu_config` UPDATE only on the beta columns and `updated_by`) |
| `ccu-service-role-grants-rollback.sql` | restores the exact previous ACLs |
| `ccu-service-role-auth-email.sql` | `grant select (id, email) on auth.users to service_role` (separate: it is the auth schema) |
| `ccu-service-role-auth-email-rollback.sql` | revokes it |

## How the matrix was derived (not guessed)
1. `tests/db/bootstrap-prod-acl.sql` + the production-only corrections rebuild a local PostgreSQL 17 whose ACLs on all 28 public tables, views and sequences equal production's (test PG-1 compares them with a snapshot read from production).
2. The whole database suite was run with every `db.rpc` call made as `service_role` (`CCU_PROD_ACL=1 CCU_RPC_ROLE=service_role`). With no grants: 148 of 316 tests failed with "permission denied".
3. With all DML granted: 316 of 316 passed. Each privilege (delete, insert, update, select) was then removed from every table and put back only where tests were denied, until the set was stable. Delete was needed nowhere by any SQL function; sequences needed nothing (identity columns); neither view is used by a function.
4. Privileges used only by the Edge Function code (not through SQL functions) were added from the code and are tested one by one in PG-5 (audit insert, config read/update, deployment read, beta_access read/update/delete, trial reads and writes, ledger upsert, payment reads, `payment_events` finish/fail, migration report), with refusals (no delete on payments, no truncate, no price change through `ccu_config`, no store-mode change, no sequence use).
5. Final: whole suite 324/324 as `service_role` on production's privileges with the final files (`npm run test:service-role`); 324/324 in the default mode; mutation checks (a missing privilege, an extra truncate, an updatable price column) are all detected.

## Not covered (stated plainly)
- Edge Function code itself is not executed here (no Deno/PostgREST); its direct table calls are represented by the equivalent SQL in PG-5.
- Not verified on production. Applying either file there needs a separate approval; the functions that use these tables are not deployed yet.
