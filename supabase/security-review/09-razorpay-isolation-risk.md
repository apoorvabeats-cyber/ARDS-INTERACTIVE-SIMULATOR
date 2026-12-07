# 9. Razorpay test/live isolation: the exact risk and a recommended server-side design

Status: **analysis and recommendation only. No code or database change has been made or will be made without review.** Evidence labels as in `README.md`. Code references are to PR #59/#60 content present in this branch.

## 9.1 What Razorpay itself guarantees (from Razorpay's public documentation, UNVERIFIED by this project)

- Test and live use the **same API address** (`https://api.razorpay.com/v1`) and the same request shapes. The mode is decided only by the **key pair** (`rzp_test_...` or `rzp_live_...`). Payment and order ids carry no mode marker that the implementation team found.
- Entities created in test mode do not appear in live mode and the reverse; webhooks set up in test mode are separate from live webhooks (separate secrets can be chosen).

So a server holding **live** keys cannot read a **test** payment (the lookup is refused or "not found"), and a server holding **test** keys cannot read a live payment. That is the only isolation that exists, and it is applied by Razorpay, not by CCU.

## 9.2 How the CCU server uses the key, and what it checks (source, LOCAL)

1. `create-payment-order` creates an order or subscription with the project's own key and returns `key_id` to the browser, so the browser's Checkout runs in whatever mode that key has.
2. `verify-payment` checks the checkout signature (HMAC with `RAZORPAY_KEY_SECRET`), then `settleRazorpayPayment` re-reads the payment from Razorpay **with the same key**, requires a matching order row created earlier **in this project's database** (`ccu_expected_amount`, owner must be the caller), checks amount, currency and order, and calls `ccu_settle_payment`.
3. `payment-webhook` verifies an HMAC with `RAZORPAY_WEBHOOK_SECRET`, then does the same re-read and settle.
4. **No Edge Function checks which mode the key is in.** `grep` finds `rzp_test_`/`rzp_live_` only in `tests/sandbox/staging-gates.mjs` and the Razorpay probe script, which are **offline operator scripts**, not runtime code.
5. `payment_transactions` has an `environment` column (`Production`, `Sandbox`, `Test`, `Unverified`) with an immutability trigger, and `ccu_store_env_allowed()`/`ccu_entitlement_envs()` decide what counts. But `ccu_settle_payment` and `ccu_begin_checkout` never set it for Razorpay rows: **every website payment is stored as `Production`** (the column default), whatever the key mode. The migration comment says so on purpose for staging ("website payments made with the payment provider's test keys" count in staging).
6. The Apple/Google store path is different and is database-enforced: the store's own data classifies the order, and production refuses anything not `Production`.

## 9.3 The exact risk

**Razorpay isolation relies on separate projects, separate credentials and separate webhook secrets, not on a database-enforced transaction environment.** If the production project is ever given test keys, the system has no second line of defence:

| # | Scenario | What happens today | Result |
|---|---|---|---|
| R1 | **Production project holds `rzp_test_` keys** (wrong value pasted, an old secret not rotated, a staging secret copied across) | Orders are created in test mode; Checkout accepts a test card; signature verifies (test secret); re-read succeeds (test key); the order exists in the production DB; `ccu_settle_payment` records it with `environment = 'Production'` | **A free test payment grants real paid access and enters the production ledger and revenue reports.** Any signed-in user could do it. Nothing alerts. |
| R2 | **Staging project holds `rzp_live_` keys** | Real card charges in staging; real money moves; staging ledger holds real payments | Customer harm and accounting confusion. Caught only if the gate script was run before the session |
| R3 | A test-mode webhook is pointed at the production URL with the production webhook secret | HMAC passes; the production server re-reads the payment with its **live** key; the test payment is not found; the delivery fails and is retried | No grant (provider isolation holds), but repeated 500 retries and noise. If R1 also holds, it is accepted |
| R4 | Same test keys in both production and staging | Orders exist only in the DB that created them; a payment made against a staging order is "unknown order" in production | No cross-grant; both are wrong because production uses test keys (R1) |
| R5 | A production backup is restored into staging (the migration document's "staging-copy procedure") | Staging holds real customers, payments and live mandate references; staging has test keys | Real customer data in staging (conflicts with gate 10); cancel/refund calls against live mandate ids fail "not found" and are reported, not worked around; risk of operating on live ids if a live key is ever set |
| R6 | A staging database is restored into production, or a test-mode `Production`-labelled row is copied | Rows are indistinguishable from live rows | Test payments in the production ledger |
| R7 | Same webhook secret reused in test and live | A test webhook delivery passes HMAC in production | Only harmless while production holds live keys (R3) |

**Can a test payment ever grant production entitlement or enter a production ledger?** In the *correct* configuration the analysis says no: three provider-side facts (the key scopes the lookup, the signature uses the key secret, the order must exist in this DB) each block it. In the *misconfigured* configuration R1 the answer is **yes, with no detection**. The implementation team has **not tested** this against real Razorpay; the local tests use a fake Razorpay that has no concept of mode.

## 9.4 Recommended robust server-side solution (NOT implemented; each part needs review before any change)

Principle: the database and the server, not the operator, must refuse a payment whose environment does not match the deployment.

1. **Declare the payment environment in the database, once, by SQL only.** Add `payment_env` ('live' | 'test') to `ccu_deployment` (the table that already holds `store_mode`, writable only by SQL). Production = `live`, staging = `test`. A missing row means `live` (the strict one), like `ccu_store_mode()`.
2. **Derive the provider mode on the server from the key actually used**, not from configuration text: `rzp_live_` -> live, `rzp_test_` -> test, anything else -> refuse. One helper used by every function that touches Razorpay (`create-payment-order`, `verify-payment`, `payment-webhook`, `cancel-auto-renew`, admin payment actions). At function start compare it with the database's `payment_env`; on mismatch **fail closed**: HTTP 503 `gateway_environment_mismatch`, write an audit row, create no order, settle nothing.
3. **Record the mode on every row and have the database enforce it.** Reuse the existing `environment` column and its immutability trigger: set it from the key mode (live -> `Production`, test -> `Test`) in `ccu_begin_checkout`, `ccu_settle_payment`, mandate and refund/dispute writers; reject inside SQL (like `ccu_store_env_allowed` does for store orders) any write whose environment is not allowed by `ccu_deployment`. Result: even a buggy or misconfigured function cannot put a `Test` row into a production ledger, and `ccu_entitlement_envs()` in production stays `Production` only. Decide explicitly whether staging should count `Test` website rows (today it counts `Production`-labelled ones).
4. **Bind each order to the project that created it.** On order and subscription creation add server-written notes (for example `ccu_project_ref`, `ccu_env`); on settle, require the fetched entity's notes to match this deployment. The reviewer must confirm which Razorpay entity (order, payment, subscription) reliably returns those notes. This defeats cross-project replay even if keys were wrong.
5. **Backfill carefully.** Existing rows were all written as `Production`. Do not guess: classify existing production rows by reading Razorpay with the live key (read-only reconciliation, as the migration already does for mandates), mark any that cannot be confirmed `Unverified` (which never grants), and review every row that would lose access before applying (see the entitlement-preservation topic).
6. **Make drift visible.** An administrator report (and an alert) listing any production row whose environment is not `Production`, any function that refused for mismatch, and any webhook delivery that failed lookup; run the same check in the staging gate script, but treat that script as a convenience, never as the control.
7. **Operational controls that remain necessary:** separate webhook secrets per environment; never restore production data into staging without anonymising and never restore staging into production; separate secret stores; no key pasted in chat or files.

Alternatives considered: a separate Razorpay **account** for staging (stronger separation, more setup, does not remove the need for items 1-3); relying on the gate script alone (rejected: offline, voluntary, and the exact control that is not in the runtime path).

## 9.5 What the external payment reviewer must assess

1. Is R1 real: can the production server be configured with test keys, and does anything stop a test payment from granting access? (Attempt it in staging only, with a deliberate mismatch.)
2. Does Razorpay's API expose any field that distinguishes test from live on payment, order, subscription, refund and webhook payloads (including a webhook `mode`), and can that be used as an independent check?
3. Do the recommended items 1-4 close R1-R7 without breaking idempotency, the ledger replay, or entitlement preservation? Which should be mandatory before live payments?
4. Is it acceptable that `environment` for website payments has been `Production` for all existing rows, and how should existing rows be classified?
5. Are there other paths that call Razorpay or write payment rows without going through the helper (admin actions, backfill, reconciliation, cancel paths)?
6. Do staging-copy and restore procedures create unacceptable data or environment mixing?
7. Should the staging gate script's checks also run inside the functions at start-up?

No database change, function change or migration has been made for any of this. Implementation, if approved, would be a separate change with its own tests (including a fake Razorpay that has modes) and a review before any run.
