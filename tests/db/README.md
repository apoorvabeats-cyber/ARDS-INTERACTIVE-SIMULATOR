# Payment database tests

These run the **real** migrations (`supabase/sql/ccu-access-migration.sql`, then `ccu-payment-integrity-migration.sql`, unchanged) on a **real PostgreSQL 17**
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
| `migration-docs.test.mjs` | every SQL block in `supabase/MIGRATION-payment-integrity.md` runs and returns what it says |
| `migration.test.mjs` | production-shaped data is kept and backfilled; duplicate rows abort with nothing changed; re-running is harmless; nothing is dropped |

A fake provider can only be as right as its reading of Razorpay's documentation. These tests are not evidence that Razorpay, Google Play or the App Store behave as documented.
