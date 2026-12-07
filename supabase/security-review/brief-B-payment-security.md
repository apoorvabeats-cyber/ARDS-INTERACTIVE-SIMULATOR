# Reviewer brief B: payment security (PR #59, PR #60, Razorpay, ledger, stores)

You are asked for an **independent** review. The implementation team's own checks are a self-audit. **No provider sandbox integration has been tested**: not Razorpay (test or live), not Apple Sandbox, not Google licence testers, not real notification delivery, not a real Supabase project, and no native app exists. All evidence so far is LOCAL (real PostgreSQL, real Deno) or SIMULATED (fake Razorpay and fake store APIs that follow the providers' documentation). 62 staging scenarios are recorded BLOCKED (0 pass, 0 fail).

## Exact commits (verified against GitHub on 2026-12-06)
| What | Reference | Commit |
|---|---|---|
| PR #59 "Add unified access: 15-minute trial, beta controls, Rs 580 monthly subscription" (open, base `main`) | head of `feature/ccu-15-minute-trial` | **`e7c29d9588a232188b57fc6a49ad34e1fc626050`** |
| PR #60 "Live-provider sandbox and runtime verification preparation" (open, **draft**, base = #59's branch) | head of `feature/ccu-live-provider-sandbox-prep` | **`e264a992ed597258ab9c6a58dfa0247ce06f2504`** |
| Premium branch (stacked on #60; contains the same payment code, plus premium protection, brief A) | `feature/ccu-premium-content-protection` | code `63f285d`; tip in the handoff message |

Re-verify before you start: `gh api repos/apoorvabeats-cyber/ards-interactive-simulator/pulls/59 --jq .head.sha` (and 60). If either head moved, say so in your report. #59 is +29,402/-53 lines in 123 files against `main`; #60 is +8,537/-618 in 76 files against #59. Review #59 first, then the delta in #60.

## Read first
`supabase/README-access.md` ("Payment integrity", "Subscription policy", "Provider calls", "Live integration limits"), `supabase/MIGRATION-payment-integrity.md`, `NATIVE-BILLING.md`, `STAGING-GUIDE.md`, `STAGING-SETUP-CHECKLIST.md`, `STAGING-TEST-MATRIX.md`, `STAGING-RUN-RESULTS.md`, `SANDBOX-TEST-MATRIX.md`; then `supabase/security-review/07-payment-review-handoff.md`, **`09-razorpay-isolation-risk.md`**, **`10-owner-decisions-pending.md`**.

## Code to read
`supabase/sql/ccu-access-migration.sql`, `ccu-payment-integrity-migration.sql` (about 1,500 lines: ledger `ccu_settle_payment`, checkout, reversals, disputes, mandates, store periods, environment isolation); `supabase/functions/_shared/payflow.mjs`, `payments.mjs`, `payio.ts`, `storeflow.mjs`, `stores.mjs`, `storeio.ts`, `providererr.mjs`, `appleapi.mjs`, `applejws.mjs`, `applechain.mjs`, `applepure.mjs`, `entitlement.mjs`, `trial.mjs`, `policy.mjs`; functions `create-payment-order`, `verify-payment`, `payment-webhook`, `cancel-auto-renew`, `verify-google-purchase`, `verify-apple-transaction`, `google-play-notifications`, `apple-notifications`, `admin-access`, `get-entitlement`.

## Reproduce locally (offline)
```
git clone https://github.com/apoorvabeats-cyber/ards-interactive-simulator.git && cd ards-interactive-simulator
git checkout e7c29d9                      # PR #59
cd tests/db && npm ci && npm test         # real PostgreSQL 17 (embedded), real migrations, fake Razorpay; run as a non-root user
cd ../.. && node --test tests/access/*.test.mjs supabase/functions/_shared/*.test.mjs
python3 tests/admin-ui/browser.py         # needs Playwright + Chromium
git checkout e264a99                      # PR #60 adds tests/runtime (Deno) and tests/sandbox
cd tests/runtime && npm install && node run-apple-deno.mjs
node ../sandbox/staging-gates.mjs --offline    # reads the environment only; an --offline run is never a clearance
```
Provider-facing probes in `tests/sandbox/` (`razorpay-testmode-probe.mjs`, `apple-live-readonly.mjs`, `google-play-readonly-probe.mjs`) are read-only by design (the Razorpay probe refuses a live key; the Apple check needs no credentials and only downloads Apple's public certificates; the Google probe reads one licence-tester purchase). Read each script's header first and run them only with test credentials the owner supplies for staging. Do not make a real payment.

## Review topics (each is detailed in file 07; the first one is the most important)
1. **Razorpay isolation (file 09; frozen finding F4; owner decision D3).** Can a test payment ever grant production entitlement or enter a production ledger? The team's analysis: not in the correct configuration; **yes, undetected, if production holds test keys**, because Razorpay rows are always stored with `environment = 'Production'` and no function checks the key mode. Assess the recommended design (items 1-4 in 9.4) and say what must exist before live payments.
2. **Payment duplication and idempotency:** webhook plus browser verify races, replays, out-of-order events, double tap, mandate plus manual payment, store plus web.
3. **Payment ledger:** `ccu_settle_payment` and the replay model (one calendar month per valid payment, reversals remove only their month); rounding, timezone and month-end behaviour; admin actions and audit trail.
4. **Refunds and disputes:** partial refund (D1) and open dispute (D2) behaviour are **owner decisions, PENDING** (file 10; D3 and D4 are also pending). Review today's behaviour for correctness and abuse; do not assume either decision.
5. **Apple and Google verification:** certificate chain to pinned Apple Root CA G3, revocation/OCSP rules, bundle/app/environment checks, account binding (`appAccountToken`, obfuscated account id), Google `subscriptionsv2` and acknowledgement, pending purchases, voided purchases, notification authentication (Pub/Sub token, App Store V2).
6. **Purchase restoration:** not built natively; review the server contract in `NATIVE-BILLING.md`, rebinding rules, and the cross-account cases.
7. **Migration and entitlement preservation:** `MIGRATION-payment-integrity.md`; run the preview and the before-and-after comparison on **staging data only**; confirm no paying customer loses access and no lapsed account gains it; review the `entitlement_floors` mechanism and its release rule.
8. **Cross-environment isolation for store orders** (database-enforced: `ccu_deployment.store_mode`) versus Razorpay (not enforced).

## Hard limits
No production access, no production keys, no real customer data, no real payment, no live Razorpay key (the gate script refuses `rzp_live_`). Test credentials only, supplied by the owner for a separate staging project that does not exist yet. Do not run the payment migration on production. **Production testing is not authorised.** The four owner decisions D1-D4 (partial refund, open dispute, Razorpay isolation approval, Git history) are PENDING and are the owner's; give risks and options only, and do not assume any of them. The proposed isolation design in `09` is NOT IMPLEMENTED.

## Policy that must not change
Rs 580 per month; 15-minute trial; beta rules; no voluntary refunds.

## Deliverable
A written report with severity-ranked findings, reproduction steps, the evidence label for each (STAGING-VERIFIED only for what you saw on staging), what you could not test, a clear answer to the Razorpay isolation question, and a list of blockers that must be closed before any live payment or production migration.
