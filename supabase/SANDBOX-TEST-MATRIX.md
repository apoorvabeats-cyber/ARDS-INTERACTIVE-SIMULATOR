# Sandbox test matrix (Razorpay test mode, Google Play licence testers, Apple Sandbox)

> **See also:** `STAGING-GUIDE.md` (how to set staging up and the 10 safety gates) and `STAGING-TEST-MATRIX.md` (the 62 scenarios, A-F, with the required fields and honest NOT RUN statuses). This older document keeps the probe steps (section 2) and the detailed provider checks.

Purpose: after PR #59 is reviewed, run these scenarios against the providers' own **sandboxes** to confirm what the automated tests can only simulate. Nothing here needs production credentials, a production deploy or a real purchase.

**Status of this document.** It is a plan plus checklists. No row below has been run against a real provider yet (the build sandbox cannot reach Razorpay, Google or Apple, and no sandbox accounts exist). Every "Expected" column states what the code and the automated tests guarantee; every "Confirm in sandbox" column states what only the real provider can show.

## 0. Safeguards (apply to every run)

- Use a **separate Supabase project** (staging), never production. Run `ccu-payment-integrity-migration.sql` there only. Do not point staging at production data.
- Razorpay: `rzp_test_` keys only. The probe scripts refuse a live key. Google: licence-tester accounts and a test track only. Apple: Sandbox Apple IDs only (App Store Connect > Users and Access > Sandbox).
- Secrets live in the staging project's secrets store or your shell environment. Never commit them, never paste them into a ticket or chat. The probes print and write no credentials.
- Do not change the plan (Rs 580 monthly), the 15-minute trial, the beta access rules or the entitlement policy to make a test easier. Use shorter provider-side periods instead (the providers accelerate sandbox renewals).
- No voluntary refunds exist in the product. A "refund" row means a refund made **by the provider** (Razorpay Dashboard, Play Console, Apple), which the system must record and reverse.

## 1. What you need

| Item | Where | Secret names the functions read |
|---|---|---|
| Staging Supabase project with the migration applied | Supabase | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (set by Supabase) |
| Razorpay test keys and a test-mode plan (Rs 580 / monthly) | Razorpay Dashboard, Test Mode | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_PLAN_ID`, `RAZORPAY_WEBHOOK_SECRET` |
| A test-mode webhook pointing at `payment-webhook` with the subscription, payment, refund and dispute events | Razorpay Dashboard | (webhook secret above) |
| Google service account with Play Console API access, an app on a test track with subscription `ccu_monthly`, licence testers, Pub/Sub topic + push subscription to `google-play-notifications` | Play Console, Google Cloud | `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_PACKAGE_NAME`, `GOOGLE_PRODUCT_ID`, `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT` (the push subscription's OIDC audience and service account) |
| Apple in-app purchase key, subscription `ccu_monthly`, Sandbox testers, Server Notifications V2 URL (sandbox) set to `apple-notifications` | App Store Connect | `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_BUNDLE_ID`, `APPLE_APP_ID`, `APPLE_PRODUCT_ID`; leave `APPLE_ENVIRONMENTS` at its default (Production,Sandbox) and `APPLE_ONLINE_CHECKS` unset (revocation checks on) |
| A native app build (there is none in this repository) that starts a purchase and sends the transaction/purchase token to `verify-apple-transaction` / `verify-google-purchase` | your app project | - |

Deploy the **bundled** functions (`supabase/functions-bundled/*.ts`) to staging, exactly as production would get them.

## 2. Step 0: runtime and read-only probes (run first, change nothing)

| # | Command | Needs | Proves |
|---|---|---|---|
| P1 | `cd tests/sandbox && npm install && node apple-live-readonly.mjs` | internet only | Apple Root CA G3 downloaded from apple.com has the pinned fingerprint; the WWDR intermediate is signed by it and has Apple's marker extension; Apple's real OCSP responder answers "good" for it, through the same code the functions run |
| P2 | `RAZORPAY_KEY_ID=rzp_test_... RAZORPAY_KEY_SECRET=... node tests/sandbox/razorpay-testmode-probe.mjs` | test keys | what Razorpay really returns for an unknown subscription/payment id, and for cancel errors (our code assumes HTTP 400 "The id provided does not exist" as well as 404) |
| P3 | same plus `RAZORPAY_PLAN_ID=plan_... ... --create` | test keys, test plan | the real shape of a created subscription (`status: created`, `current_start/current_end: null`), cycle-end cancel of a never-paid subscription (HTTP 400), immediate cancel, cancel-again (HTTP 400, "not cancellable in cancelled status"), read-back status `cancelled`. Creates one test-mode subscription and cancels it; no charge is possible without a checkout |
| P4 | `GOOGLE_SERVICE_ACCOUNT_JSON=... GOOGLE_PACKAGE_NAME=... GOOGLE_PROBE_PURCHASE_TOKEN=... [GOOGLE_PROBE_RENEWAL_ORDER_ID=GPA...N] node tests/sandbox/google-play-readonly-probe.mjs` | service account, one licence-tester purchase token | `subscriptionsv2.get` has `lineItems[].latestSuccessfulOrderId`; `orders.get` works for the signup order **and** a renewal order; `total` parses as Money; `createTime` is present; the order carries the purchase token |
| P5 | deploy to staging, call `verify-apple-transaction` once with a Sandbox transaction, read the function log | staging project | the log line `apple verification backend: official` or `pure` shows which implementation Supabase's hosted runtime selected (see tests/runtime/README.md) |

Record the outputs (they are saved under `tests/sandbox/out/`, which is git-ignored) in the PR before continuing.

## 3. End-to-end matrix

"Verify by" uses the staging database (SQL editor) and the admin page. Table names: `user_subscriptions` (current state), `store_periods` (Google/Apple orders), `payment_transactions` + `payment_periods` + `payment_reversals` (Razorpay), `payment_mandates` + `payment_mandate_events` (Razorpay auto-renewal), `access_audit_log`.

### 3.1 Razorpay test mode (website)

| ID | Scenario | How to trigger | Expected (guaranteed by automated tests) | Confirm in sandbox |
|---|---|---|---|---|
| R1 | Purchase, one month | Checkout with a test card; complete payment | Order verified with Razorpay's own payment record; one `payment_periods` row; `user_subscriptions.subscription_status = active`; expiry = purchase + 1 calendar month; success email/notification once | Razorpay fields we read exist in the real payment (`order_id`, `amount` = 58000, `currency` INR, `status` captured, `method`) |
| R2 | Purchase with auto-renewal ticked | Same, with the auto-renew box | Mandate created `created` -> `authenticated`/`active` on webhooks; consent row stored; first charge makes the period | Real subscription webhook order: `authenticated`, `activated`, `charged` |
| R3 | Renewal | Wait for the test subscription's next charge (use the shortest period Razorpay's test mode allows) or use Razorpay's test-mode controls | `subscription.charged` adds a month after the current paid-through date; payment id never applied twice | The real `subscription.charged` payload carries `payload.payment.entity` and `payload.subscription.entity.current_start/current_end` |
| R4 | Failed renewal | Use Razorpay's test card/UPI that fails the recurring charge | `subscription.pending` -> renewal_failed; **access is not extended** and no grace period starts; mandate `pending`/`halted` | Real event names and the status string (`pending`, `halted`) |
| R5 | User turns auto-renewal off | In the app, "cancel auto-renew" | Provider asked to cancel at cycle end; if Razorpay answers 400 (no billing cycle yet) it is cancelled immediately; mandate `cancel_requested` -> `cancelled` on the webhook; paid access continues to the stored date | P3 results; webhook `subscription.cancelled` arrives |
| R6 | Cancel when Razorpay already cancelled it | Cancel the same subscription twice | HTTP 400 "not cancellable in cancelled status" is not an error: the status is read back and confirmed (test M11) | P3 shows the real 400 text |
| R7 | Unknown / foreign subscription id | Admin "verify" on a made-up id | Reported `not_found`, **never** treated as cancelled; flagged for an administrator (test M11, both HTTP 400 and 404) | P2 shows which status Razorpay really uses |
| R8 | Refund by the provider | Razorpay Dashboard (test mode) > payment > Refund | `refund.processed` webhook: the period is reversed; access ends unless another valid period covers it; audit row; no notice to the user is invented | Real `refund.*` payload fields (`id`, `payment_id`, `amount`, `status`) |
| R9 | Partial refund | Refund less than 58000 paise | Recorded as partial, access unchanged | same |
| R10 | Dispute / chargeback | Razorpay test-mode dispute simulation, if offered | Dispute rows; administrators alerted; a lost dispute reverses the period | Whether test mode can simulate disputes at all (to confirm with Razorpay) |
| R11 | Webhook replay and signature | Re-send a delivered webhook from the Dashboard; send one with a wrong secret | Replay applied once; bad signature rejected | - |
| R12 | Account entitlement changes | Beta approval, trial use, delete-account | Unchanged by any of the above except through the documented rules (15-minute trial, beta rules, entitlement floors) | - |

### 3.2 Google Play (licence testers, test track)

| ID | Scenario | How to trigger | Expected | Confirm in sandbox |
|---|---|---|---|---|
| G1 | Purchase | Licence tester buys `ccu_monthly` in the test-track app; app sends the token to `verify-google-purchase` | `subscriptionsv2.get` state ACTIVE; the order from `lineItems[].latestSuccessfulOrderId` is read with `orders.get`; price = `orders.get total` (never `recurringPrice`, never Rs 580 by assumption); `store_periods` row `valid`; token acknowledged | P4; the real `total` for a test order (it may be 0 or a test amount: both are handled) |
| G2 | Renewal (accelerated by Google in testing) | Wait for the test renewal; Pub/Sub delivers `SUBSCRIPTION_RENEWED` | The notification only prompts a re-read; a new order id `GPA.xxxx-xxxx-xxxx-xxxxx..0` becomes a second `store_periods` row, priced by its own `orders.get` and dated by its `createTime` (test G8) | **Renewal order ids**: the exact id shape and that `orders.get` returns the renewal order (P4 with `GOOGLE_PROBE_RENEWAL_ORDER_ID`) |
| G3 | User cancels in Play | Play Store > Subscriptions > Cancel | State CANCELED; access stays to `expiryTime`; auto-renew off | notification type 3 |
| G4 | Grace period / on hold / pause | Make the tester's payment method fail (test cards) | IN_GRACE_PERIOD: store grace applies; ON_HOLD/PAUSED: no access | which states a tester can reach |
| G5 | Refund / void of one order | Play Console > Order management > refund a test order | `voidedPurchaseNotification` names one order; `orders.get` must say REFUNDED; only that order is reversed (tests G6, D1-D5); a void that arrives before the purchase is verified is held and applied later | Real `voidedPurchaseNotification` field names and timing; `orders.get` state after a refund |
| G6 | Revoke | Play Console revoke on a test subscription | Token-level revocation ends the token's access | notification type 12 |
| G7 | Wrong account / replayed token | Send another account's token to `verify-google-purchase` | Refused (`obfuscatedExternalAccountId` must match the signed-in account); an order owned by someone else is refused | - |

### 3.3 Apple App Store (Sandbox)

| ID | Scenario | How to trigger | Expected | Confirm in sandbox |
|---|---|---|---|---|
| A1 | Purchase | Sandbox tester buys `ccu_monthly`; app sends the transaction id to `verify-apple-transaction` | Apple's API returns signed data; every JWS passes chain-to-pinned-root, signature, **OCSP**, bundle id, app id, environment; `store_periods` row `valid`; price from the signed transaction | P1 and P5: real Apple certificates and OCSP answers; which backend (`official`/`pure`) ran on Supabase |
| A2 | Renewal (accelerated in Sandbox) | Wait; `DID_RENEW` arrives at `apple-notifications` | Outer `signedPayload` and the inner transaction/renewal are each verified; a new `transactionId` becomes a second period | notification shape and `appAccountToken` handling |
| A3 | Auto-renew off | Settings > Subscriptions in the sandbox account | `DID_CHANGE_RENEWAL_STATUS`; access to `expiresDate` | - |
| A4 | Billing retry / grace / expiry | Let a sandbox renewal fail | `DID_FAIL_TO_RENEW`, `GRACE_PERIOD_EXPIRED`, `EXPIRED` follow Apple's own grace | - |
| A5 | Refund / revoke | **To confirm**: how to produce a signed `REFUND`/`REVOKE` in Sandbox (App Store Connect's "request a test notification" sends only the TEST type; Xcode's local StoreKit data is unsigned by Apple and is **refused** by design) | Covered today only by locally signed fixtures (tests A/B/C in `apple-verification.test.mjs`): a refunded transaction reverses that order only | Whether Apple offers a sandbox refund path; if not, this remains untested end to end until the first production refund |
| A6 | Forged or foreign data | Replay a notification with one character changed (use a copy; do not touch Apple) | Rejected, HTTP 401, nothing changes, audit row | - |
| A7 | Apple OCSP unreachable | Block `ocsp.apple.com` for one request in staging (egress rule) | HTTP 500 so Apple retries; nothing recorded as valid | retry timing |

### 3.4 Cross-cutting entitlement checks (run after each group)

| ID | Check | SQL / page |
|---|---|---|
| X1 | One platform's reversal never removes another platform's access | `select platform, subscription_status, expiry_date from user_subscriptions where user_id = '<u>'` |
| X2 | Access = the latest valid period end across platforms, never more | admin page > account > access; compare with `store_periods`/`payment_periods` |
| X3 | Every state change has an audit row | `select * from access_audit_log where target = '<ref>' order by at` |
| X4 | Nothing was recorded for a rejected input | counts in `store_periods`/`payment_periods` unchanged after A6/G7 |
| X5 | The Rs 580 plan row and the trial/beta settings are unchanged | `select * from ccu_plan_versions; ` and the admin settings page |

## 4. Exit criteria for "ready for a production review"

1. P1-P5 all pass on staging and their outputs are attached to the PR.
2. R1-R9, G1-G6 and A1-A4, A6 pass; R10, A5 and A7 each either pass or are written down as "cannot be tested in sandbox, accepted risk" by the owner.
3. No row produced an unexplained entitlement change (X1-X5).
4. The Apple backend that ran on Supabase is recorded. If it is `pure`, one Apple Sandbox purchase and one renewal were verified end to end with it.
