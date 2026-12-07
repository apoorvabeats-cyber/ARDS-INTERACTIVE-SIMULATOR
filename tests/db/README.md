# Payment database tests

These run the **real** migrations (`supabase/sql/ccu-access-migration.sql`, then `ccu-payment-integrity-migration.sql`, unchanged; the default test database also has the staging hardening migrations listed in `supabase/sql/STAGING-HARDENING-ORDER.md`, and `freshDb('ccu_template')` is the database without them) on a **real PostgreSQL 17**
(`embedded-postgres`, started automatically on a random port), and drive `supabase/functions/_shared/payflow.mjs` (the same code the Edge Functions run)
against a fake Razorpay. Concurrency tests use several database connections at once. No network, no Supabase, no Razorpay.

```
cd tests/db
npm ci
npm test            # node --test --test-concurrency=1 *.test.mjs
```

PostgreSQL refuses to run as root. On a normal laptop that is a non-issue. In a root-only container: `useradd -m pguser && chmod -R a+rX <repo> && runuser -u pguser -- npm test`.

| file | proves |
|---|---|
| `payment-atomicity.test.mjs` | write failure leaves nothing half applied and a retry applies it (1); legacy captured-but-unapplied payment recovered (2); duplicate / racing webhooks apply once (3); two tabs (10); concurrent first purchases (11) and concurrent settlements (12) |
| `reversals.test.mjs` | refund of the oldest of three months (4); old reversal cannot revoke a newer period (5); duplicate refund events (6); partial refund (7); dispute created (8), won and lost (9) |
| `checkout-mandates.test.mjs` | duplicate open orders (13); two mandates (14); cancellation failure and retry (15); cancellation then late events (16); consent persistence (17) |
| `billing-admin.test.mjs` | calendar-month alignment and provider dates (18); manual renewal before expiry (19); admin actions and audit log (20); price lock; browser roles cannot call the payment functions |
| `legacy-backfill.test.mjs` | 1, 3, 6 and 12 legacy `sub_...` auto-renew payments dated when they happened (never at migration time) and the existing expiry kept; capture-time provenance; active / cancelled / unknown / duplicate mandates; cancel and reconcile after the migration; operator-adjusted expiry; legacy grace; fully and partly refunded; floor lowering by a verified reversal; rerun |
| `reversal-integrity.test.mjs` | an administrator's catch-up and the real refund webhook count once (by the provider's refund id); two partials; duplicates; pending then processed; refund before payment; refund above the captured amount and the database invariant; full reversal after partials; synthetic ids refused |
| `store-billing.test.mjs` | Google and Apple (fake servers) on a real database: auto-renew off, cancellation with access, renewal after cancellation, store expiry, store price and currency, duplicate and out-of-order notices, voided / refunded older orders, revocation, expiry, ownership, restore |
| `apple-verification.test.mjs` | Apple's official verifier with a generated certificate chain (the real Apple root is pinned by fingerprint; the test chain is swapped in only through the verifier's own root-certificate parameter): good transaction / renewal / notification; wrong root; tampered payload; expired; wrong bundle id, app id or environment; Xcode refused; revoked or unreachable status check; ids that do not match; section C runs a REAL OpenSSL OCSP responder: good, revoked leaf, revoked intermediate, unknown, unreachable, HTTP 500, garbage. `APPLE_LIB=pure` runs the whole file against the pure-JS verifier |
| `apple-differential.test.mjs` | the official library and the pure-JS verifier (used where the official one cannot run: Supabase's hosted Deno 2.1.4) must give the same decision on valid data, wrong app / environment / chain, expiry, 500 bit-flip mutations, a forged inner transaction; plus the runtime probe (no database needed) |
| `google-verification.test.mjs` | price, currency and time from `orders.get` (never `recurringPrice`); an unreadable order is flagged and unpriced; void/refund confirmed against the order; a void for an unknown token held and applied later; overdue alert |
| `mandate-admin.test.mjs` | the administrator workflow for unverified mandates against a fake Razorpay that records every call: list; verify (active / cancelled / completed / not found / unavailable / unrecognised); cancel (confirmed / failed / not found); reason mandatory; administrator, time and provider answer recorded; "not found" never becomes "cancelled"; nothing silently active; audit trail |
| `hardening-fb-fc.test.mjs` | F-B (`ccu_config.updated_by` unreadable by browsers; staging_08) and F-C (helper functions executable only by `service_role`; staging_09), each against the database without them (before / after) |
| `replay-order-fg.test.mjs`, `replay-order-fg-validation.test.mjs` | F-G (staging_10): renewals settled in any order end at the fair date when every valid payment has a complete, plausible provider cycle (partial correction: FG-3/FG-4 show late `payment.captured` events without cycle information are still misattributed; F-H open); fallback to `captured_at` for missing, invalid, inverted or future cycles; seeded fuzz against the previous function; read-only impact query; migration, guard and rollback |
| `search-path.test.mjs` | `ccu_lock_user` and `ccu_add_month` carry `search_path = pg_catalog, pg_temp` (staging_11): hostile-schema and temporary-type shadowing before / after, identical results and lock keys, ACLs unchanged, guard, rollback |
| `webhook-ordering.test.mjs` | duplicate and out-of-order Razorpay deliveries (WH-1..), including reverse-order renewals (WH-4b, fixed by F-G) |
| `invoice-cycle-fh.test.mjs` | F-H (code only, NOT verified against real Razorpay): a late payment whose event has no billing cycle gets its own cycle from its invoice; every doubtful invoice falls back to the previous behaviour; no invoice read when the event carries the cycle |
| `migration-docs.test.mjs` | every SQL block in `supabase/MIGRATION-payment-integrity.md` runs and returns what it says |
| `migration.test.mjs` | production-shaped data is kept and backfilled; duplicate rows abort with nothing changed; re-running is harmless; no table, column or data is dropped (only its own triggers/policies, one old function signature and one check constraint are replaced) |

A fake provider can only be as right as its reading of Razorpay's documentation. These tests are not evidence that Razorpay, Google Play or the App Store behave as documented.

## As the server key, on production's privileges
Everything above connects as the database owner. Production's default privileges differ from Supabase's historic ones (see `supabase/SERVICE-ROLE-GRANTS.md`), so a second mode exists:

```
CCU_PROD_ACL=1                 # build the databases with production's default privileges (bootstrap-prod-acl.sql) and the production-only corrections
CCU_RPC_ROLE=service_role      # every db.rpc(...) runs as service_role, like the Edge Functions
CCU_GRANTS=a.sql,b.sql         # migrations applied last (here the service_role grants)
npm run test:service-role      # all three, with the two grants files
```
`service-role-grants.test.mjs` builds those databases itself (`freshDb('ccu_prod_nogrants')`, `freshDb('ccu_prod_granted')`) and checks the exact privilege matrix, the direct operations of the Edge Functions, idempotence and the rollbacks.
