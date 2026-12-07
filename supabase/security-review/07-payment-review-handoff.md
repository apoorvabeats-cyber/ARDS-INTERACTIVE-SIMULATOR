# 7. Payment review handoff: PR #59 and PR #60

Evidence legend: see `README.md`. **The provider sandbox integrations have not been tested.** Razorpay (test or live), Google Play, the App Store, real notification delivery, a real Supabase project and a native app have not been exercised. Everything below is **LOCAL** (real PostgreSQL, real Deno) or **SIMULATED** (fake Razorpay, fake Google and Apple API responses that follow each provider's documentation). STAGING-VERIFIED: none. 62 staging scenarios are recorded as **BLOCKED**: 0 pass, 0 fail (`supabase/STAGING-RUN-RESULTS.md`).

## 7.1 The pull requests (heads verified against GitHub on 2026-12-06)

| PR | Title | State | Base | Head (verified) | Size |
|---|---|---|---|---|---|
| #59 | Add unified access: 15-minute trial, beta controls, Rs 580 monthly subscription | open, ready | `main` | `e7c29d9588a232188b57fc6a49ad34e1fc626050` (matches the expected `e7c29d9`) | 123 files, +29,402 / -53 against `main` |
| #60 | Live-provider sandbox and runtime verification preparation (stacked on #59) | open, **draft** | `feature/ccu-15-minute-trial` | `e264a992ed597258ab9c6a58dfa0247ce06f2504` (matches the expected `e264a99`) | 76 files, +8,537 / -618 against #59 |
| (branch, no PR) | `feature/ccu-premium-content-protection` | pushed, no PR | stacked on #60 | `63f285d` at handoff | about 55 files against #60 |

Both PR heads are ancestors of the premium branch. Neither PR was modified by the premium work. Do not merge any of them on the strength of this package. Review order: #59, then #60, then the premium branch.

## 7.2 What the payment system does (policy that must not change)

Rs 580 per month; one plan; optional auto-renewal (off by default, own consent tick); 15-minute trial; beta rules; **no voluntary refunds** (no refund action, button or text in the app; provider-required refunds, reversals and chargebacks are handled in the provider's own dashboard and recorded by webhooks). Website payments use Razorpay; Android and iOS use the stores' billing (server verification built, **native app and billing plugin not built**: `supabase/NATIVE-BILLING.md`).

Design points to check: price set on the server; checkout signature HMAC-SHA256 verified; payment re-fetched from the provider and amount, currency and status checked; each webhook delivery and each payment recorded once; every change is one SQL function (one transaction) building a per-account **ledger** (`payment_periods`); entitlement is a replay of valid ledger entries.

## 7.3 Dedicated review requirements

For each topic: current design, local evidence, and what the reviewer must do. "Reviewer must" items need a real or sandbox provider and are **UNVERIFIED**.

### Payment duplication
Design: unique `(gateway, payment_id)`; one open order and one open mandate per user (partial unique indexes); a capture in the last 2 minutes is refused (`recent_payment`); an unpaid order from the last 15 minutes is reused; the browser verify path and the webhook race to the same idempotent `ccu_settle_payment`; extra mandates (abandoned checkout completed later) are ended at Razorpay. Local: concurrency and replay tests on real PostgreSQL with a fake Razorpay. Reviewer must: attempt double tap, two tabs, verify-plus-webhook simultaneously, webhook replay out of order, one-time payment during an active mandate, renewal charge plus manual purchase, store purchase plus web purchase on one account; confirm exactly one month per captured payment and no double billing at the provider.

### Refunds
Design: no voluntary refunds. Provider-made refunds arrive as `refund.created`/`refund.processed`; only status `processed` reverses a month; a **partial refund is recorded and emailed but does not shorten access** (a policy choice noted as not yet approved); admin "record the provider's refunds" reads Razorpay's list and de-duplicates by `rfnd_` id. Reviewer must: issue full and partial test refunds in the Razorpay dashboard, a refund of an old payment, a refund after later payments, a repeated and out-of-order refund webhook; confirm entitlement and ledger. Decision needed from the owner: should a partial refund shorten access?

### Chargebacks and disputes
Design: `payment.dispute.*` stored with history, linked to payment and account; admins emailed on creation, `action_required` and loss; **opening a dispute does not remove access** (policy choice); a **lost** dispute reverses only its payment's month; a lost dispute is final and later conflicting events go to a human. Local: tests from the documented payload only. Razorpay test mode cannot reproduce a real chargeback. Reviewer must: review the payload assumptions against Razorpay's current documentation, decide whether access should pause while a dispute is open, and check that repeated or conflicting dispute events cannot restore or remove access incorrectly.

### Apple and Google purchase restoration
Design: server verifies the store purchase (Google `subscriptionsv2` with account binding and acknowledgement; Apple App Store Server API with `appAccountToken` binding, certificate chain to the pinned Apple Root CA G3, revocation/OCSP freshness rules); restore sends each token or transaction id to the server for verification; a purchase bound to another account is rejected. **Native side is not built**, so no restore has ever run. Reviewer must: with Apple Sandbox and Google licence testers (needs a native test build): fresh install restore, reinstall, new device, same store account on two app accounts, family sharing, pending purchases (Ask to Buy, Google pending), purchase made before signing in.

### Subscription renewal
Design: website renewal period uses Razorpay's cycle dates only when plausible (28-31 days, whole seconds), else the calendar month with an audit row; a failed renewal grants nothing and starts no grace (the website has no grace period); stores keep their own grace and hold. Reviewer must: first and second charge in Razorpay test mode, failed renewal, plan or price version behaviour (price lock per plan version), clock and timezone edges at month ends (31 Jan + 1 month), accelerated sandbox renewals for Apple and Google, notification delivery (Pub/Sub push, App Store V2) including missed and duplicated notifications.

### Cancellation
Design: cancel at cycle end (immediate only when Razorpay says no cycle has started and a fresh read shows it was never charged); any other refusal leaves the mandate unchanged and alerts an admin (`cancel_needs_review`); a mandate is cancelled in our database only after Razorpay confirms; paid access continues to the paid-through date; store cancellations keep access to paid expiry. Reviewer must: cancel immediately after subscribing, mid-cycle, after a failed charge, with Razorpay unreachable, with a wrong key or test/live mismatch (reported as not found, never as cancelled), and from the store.

### Entitlement preservation
Design: migration keeps each account's existing paid-through date (the ledger only extends it); a floor table preserves pre-migration entitlement until an administrator releases it in writing; admin actions need a reason of 10+ characters and are audited; an administrator cannot change their own access. Reviewer must: run the payment-integrity migration on a **staging copy of realistic data** (not production), compare entitlement before and after (the before-and-after report in `MIGRATION-payment-integrity.md` section 6), check that no paying account loses access and no lapsed account gains it, and check the one-time and legacy-auto-renew reconstruction (`unverified` mandates).

### Cross-environment transaction isolation
Design: a database is **production or staging** (`ccu_deployment.store_mode`, changeable only by SQL); production accepts only store orders whose environment, as the store's signed or API data says, is `Production`; staging accepts only `Sandbox` (Apple) and `Test` (Google); `Unverified` can only move to a classified value; `tests/sandbox/staging-gates.mjs` checks the project reference, `rzp_test_` keys (refuses `rzp_live_`), webhook URLs and mail. **Gap to examine (detail in `09-razorpay-isolation-risk.md`):** the database-level isolation covers store orders. `payment_transactions` also has an `environment` column, but the SQL that records a Razorpay payment (`ccu_settle_payment`, `ccu_begin_checkout`) never sets it, so every website payment is stored with the column default `Production`, whether the key used was test or live. For Razorpay, isolation therefore rests on separate projects, keys and webhook secrets and on the offline gate script. Reviewer must: confirm whether a test-mode Razorpay payment could ever be accepted by a production database (and the reverse), verify webhook secrets differ and each project only accepts its own, and review the staging-gate script's assumptions.

## 7.4 Payment integration blockers (all open)

1. No Razorpay test-mode run (payment, subscription, refund, cancel, webhook payloads).
2. No Apple Sandbox or Google licence-tester run; no native app or billing plugin exists in the repository.
3. No real notification delivery (Pub/Sub push, App Store V2).
4. No staging project, so 62 scenarios are BLOCKED.
5. Policy decisions D1 and D2 (and approvals D3, D4; see `10-owner-decisions-pending.md`) not yet given by the owner. Today a partial refund does not shorten access and an open dispute does not remove access.
6. Production data migration not rehearsed on a staging copy; the before-and-after entitlement comparison has not been run on real data.
7. Razorpay test/live isolation is not enforced by the database (see above).
8. Disputes and chargebacks are modelled from documentation only.

## 7.5 Where to look

`supabase/README-access.md` ("Payment integrity", "Subscription policy", "Live integration limits"), `supabase/MIGRATION-payment-integrity.md`, `supabase/NATIVE-BILLING.md`, `supabase/STAGING-GUIDE.md`, `STAGING-SETUP-CHECKLIST.md`, `STAGING-TEST-MATRIX.md` (62 scenarios), `STAGING-RUN-RESULTS.md` (all BLOCKED), `SANDBOX-TEST-MATRIX.md`, `supabase/sql/ccu-payment-integrity-migration.sql`, `supabase/functions/_shared/payflow.mjs`, `payments.mjs`, `storeflow.mjs`, `stores.mjs`, `tests/db/`, `tests/runtime/`, `tests/sandbox/`.
