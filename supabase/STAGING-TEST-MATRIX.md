# Staging test matrix (generated: do not edit; edit scripts/staging-matrix-data.mjs)

Companion to `STAGING-GUIDE.md`. **Nothing in this matrix has been run against a staging project or a provider sandbox.** Every scenario's staging status is **NOT RUN**. "Local automated evidence" names automated tests that pass today against fakes and a test PostgreSQL; they show the code does what the plan expects, not that Razorpay, Google, Apple or Supabase behave that way.

Run the safety gates first (`node tests/sandbox/staging-gates.mjs`); stop at the first doubt. Never run a scenario against production, and never use a real customer's account.

Fields per scenario: **Preconditions**, **Action**, **Backend result**, **Entitlement**, **Audit event**, **User-facing result**, **Local evidence**, **Real provider needed**, **Status**. Statuses: `NOT RUN` -> `PASS` / `FAIL` (fill in when run; record the date, the staging commit and who ran it).

Totals: 62 scenarios; 61 have local automated evidence; 1 need the real system for any evidence.

## A. Account and access

### A1. New user registration
- **Preconditions:** Staging project, staging Auth, a fresh test address on the test e-mail domain.
- **Action:** Sign up in the staging web app.
- **Backend result:** Auth user created; a beta_access row exists, pending.
- **Entitlement:** None: not approved, trial not started.
- **Audit event:** None required (Auth log only).
- **User-facing result:** Asked to verify the e-mail address.
- **Local evidence:** No local automated test
- **Real provider needed:** Supabase staging Auth (and its sign-up trigger).
- **Status:** NOT RUN

### A2. Email verification
- **Preconditions:** A1 done; staging mail is disabled or a sink.
- **Action:** Open the verification link; then call a protected function before and after verifying.
- **Backend result:** Before: 403 email_not_verified. After: the same call is accepted.
- **Entitlement:** Unchanged by verifying alone.
- **Audit event:** None.
- **User-facing result:** Signed in after verifying; sign-in screen before.
- **Local evidence:** Local automated evidence: PASS (`tests/admin-ui/browser.py::a4_an_unverified_email_is_refused`)
- **Real provider needed:** Supabase staging Auth + the mail sink.
- **Status:** NOT RUN

### A3. Approved beta account
- **Preconditions:** Beta program on; account verified; an administrator on the staging admin page.
- **Action:** Administrator approves the account (admin-beta / admin-access).
- **Backend result:** 200; beta_access.access_status = approved.
- **Entitlement:** Beta access (no trial, no payment needed) while the program runs.
- **Audit event:** access_audit_log: set_beta, actor = administrator, target = the account id, detail has admin_id and target_user_id. No e-mail address in the function log.
- **User-facing result:** The doctor reaches the app without a trial clock.
- **Local evidence:** Local automated evidence: PASS (`tests/runtime/bundle-exec.test.mjs::approval: the account is approved`; `supabase/functions/_shared/access.test.mjs::15 approved doctor with beta on gets beta access`; `tests/access/browser.py::t16_beta_closed_shows_the_announcement`)
- **Real provider needed:** Real staging Auth for the administrator's token.
- **Status:** NOT RUN

### A4. Non-approved account
- **Preconditions:** Verified account, pending or rejected.
- **Action:** Open a protected page and ask get-entitlement.
- **Backend result:** Entitlement none (or trial if a trial can start).
- **Entitlement:** No beta access; a rejected account never gets beta.
- **Audit event:** Rejection writes set_beta with access_status rejected and both ids.
- **User-facing result:** Subscribe screen or the trial path; never the beta content.
- **Local evidence:** Local automated evidence: PASS (`tests/runtime/bundle-exec.test.mjs::rejection: same guarantees`; `supabase/functions/_shared/access.test.mjs::17 an unapproved doctor never receives beta access`)
- **Real provider needed:** Staging Auth.
- **Status:** NOT RUN

### A5. Trial activation
- **Preconditions:** Account without beta or payment; trial never started.
- **Action:** Tap any Home button (the only thing that starts it).
- **Backend result:** start-trial creates the trial row; heartbeats count server time.
- **Entitlement:** Trial access for 15 minutes of use.
- **Audit event:** None required.
- **User-facing result:** Pill shows Free trial and mm:ss.
- **Local evidence:** Local automated evidence: PASS (`tests/access/browser.py::t02_any_home_button_starts_it`; `supabase/functions/_shared/access.test.mjs::the clock starts at the first call`)
- **Real provider needed:** Staging functions + Auth.
- **Status:** NOT RUN

### A6. Trial expiry
- **Preconditions:** A running trial.
- **Action:** Use the app until the server balance reaches 900 s (or set the staging config to a short limit).
- **Backend result:** Trial status expired; get-entitlement says none.
- **Entitlement:** None.
- **Audit event:** None required.
- **User-facing result:** Subscribe screen, one plan, one price, sign out.
- **Local evidence:** Local automated evidence: PASS (`tests/access/browser.py::t10_at_zero_the_server_is_asked`; `supabase/functions/_shared/access.test.mjs::14 the trial ends after 900 seconds of accumulated use`)
- **Real provider needed:** Staging functions.
- **Status:** NOT RUN

### A7. Paid account access
- **Preconditions:** A verified paid period (B1 or a store sandbox purchase).
- **Action:** Open a protected page; request a protected file link.
- **Backend result:** Entitlement paid with the paid-through date; signed link issued.
- **Entitlement:** Paid access to the stored expiry.
- **Audit event:** payment_captured / store order rows exist.
- **User-facing result:** App opens; account panel shows paid-through date.
- **Local evidence:** Local automated evidence: PASS (`tests/access/browser.py::t14_access_opens_only_when_the_server_reports_paid`; `tests/access/browser.py::t29_protected_file_gets_a_signed_link`)
- **Real provider needed:** Staging storage for the signed link.
- **Status:** NOT RUN

### A8. Same account on two devices
- **Preconditions:** One account, two devices or browsers.
- **Action:** Start the trial on device 1, open device 2; then play on both.
- **Backend result:** Server balance is shared; only the newest session is credited.
- **Entitlement:** Same entitlement on both; time is never double counted.
- **Audit event:** None required.
- **User-facing result:** The older session stops; the balance is the same on both.
- **Local evidence:** Local automated evidence: PASS (`supabase/functions/_shared/access.test.mjs::two tabs or two phones never double count`; `tests/access/browser.py::t21_a_second_tab_taking_over_stops_this_one`)
- **Real provider needed:** Two real devices on staging.
- **Status:** NOT RUN

## B. Website payment (Razorpay test mode)

### B1. ₹580 one-time payment
- **Preconditions:** Test keys; a verified account; Razorpay Test Mode checkout.
- **Action:** Create the order, pay with a Razorpay test card/UPI, return to the app.
- **Backend result:** verify-payment re-reads the payment from Razorpay, checks amount (58000 paise), currency, order and account, applies one period.
- **Entitlement:** Paid until one calendar month after the capture.
- **Audit event:** payment_captured; one payment_periods row.
- **User-facing result:** Access opens only after the server confirms.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::13.`; `supabase/functions/_shared/access.test.mjs::22 a verified 580 rupee payment grants access`; `tests/access/browser.py::t13_one_time_payment_is_not_trusted`)
- **Real provider needed:** Razorpay Test Mode checkout.
- **Status:** NOT RUN

### B2. Payment pending
- **Preconditions:** An order whose payment is authorised but not captured.
- **Action:** Verify, then wait for capture.
- **Backend result:** Pending: nothing applied until captured.
- **Entitlement:** None while pending.
- **Audit event:** No payment_captured row.
- **User-facing result:** "Payment not confirmed yet".
- **Local evidence:** Local automated evidence: PASS (`supabase/functions/_shared/access.test.mjs::24 an authorised-but-not-captured payment is pending`)
- **Real provider needed:** Razorpay Test Mode (a payment left authorised).
- **Status:** NOT RUN

### B3. Payment failure
- **Preconditions:** Test card that fails.
- **Action:** Pay with the failing test card; send/receive payment.failed.
- **Backend result:** No period; the checkout slot is released.
- **Entitlement:** None.
- **Audit event:** payment.failed event recorded; no period.
- **User-facing result:** Payment failed message; can retry.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::13c.`; `supabase/functions/_shared/access.test.mjs::23 invalid payments grant nothing`)
- **Real provider needed:** Razorpay Test Mode failing card.
- **Status:** NOT RUN

### B4. Duplicate webhook
- **Preconditions:** A captured payment.
- **Action:** Deliver the same webhook (same event id) twice, and once with a new event id.
- **Backend result:** One period; the repeats are duplicates.
- **Entitlement:** Unchanged after the first.
- **Audit event:** One payment_events row per event id.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/runtime/bundle-exec.test.mjs::a signed payment.captured is applied once`; `tests/db/payment-atomicity.test.mjs::3. a duplicate webhook`; `tests/runtime/bundle-exec.test.mjs::F9: the same event delivered 6 times`)
- **Real provider needed:** Razorpay Test Mode webhook redelivery.
- **Status:** NOT RUN

### B5. Successful payment with delayed webhook
- **Preconditions:** Paid in the app, webhook held back.
- **Action:** Verify first, webhook later; and webhook first, verify later.
- **Backend result:** Either order applies one period.
- **Entitlement:** Paid from the first of the two.
- **Audit event:** One payment_captured.
- **User-facing result:** Access opens as soon as one of them arrives.
- **Local evidence:** Local automated evidence: PASS (`tests/db/payment-atomicity.test.mjs::3.`; `tests/db/payment-atomicity.test.mjs::2.`)
- **Real provider needed:** Razorpay Test Mode with the webhook paused.
- **Status:** NOT RUN

### B6. Manual renewal before expiry
- **Preconditions:** An active paid period.
- **Action:** Buy another month before the expiry.
- **Backend result:** The new month is added after the current paid-through date.
- **Entitlement:** Expiry moves forward by one calendar month from the old expiry.
- **Audit event:** A second payment_captured.
- **User-facing result:** New paid-through date shown.
- **Local evidence:** Local automated evidence: PASS (`tests/db/billing-admin.test.mjs::19.`)
- **Real provider needed:** Razorpay Test Mode.
- **Status:** NOT RUN

### B7. Manual renewal after expiry
- **Preconditions:** An expired paid period.
- **Action:** Buy another month.
- **Backend result:** The month starts from the capture time.
- **Entitlement:** Access resumes for one month.
- **Audit event:** A new payment_captured.
- **User-facing result:** Access returns.
- **Local evidence:** Local automated evidence: PASS (`tests/db/billing-admin.test.mjs::19.`)
- **Real provider needed:** Razorpay Test Mode.
- **Status:** NOT RUN

### B8. Auto-renewal consent
- **Preconditions:** Account at checkout.
- **Action:** Try to start auto-renew without the tick box, then with it.
- **Backend result:** Without consent: refused. With: consent row with who, when, plan, terms version, wording fingerprint.
- **Entitlement:** None until the first charge.
- **Audit event:** Consent persisted with the provider mandate.
- **User-facing result:** Terms and consent are required before payment starts.
- **Local evidence:** Local automated evidence: PASS (`tests/access/browser.py::t12_terms_and_auto_renew_consent_are_required`; `tests/db/checkout-mandates.test.mjs::17.`)
- **Real provider needed:** Razorpay Test Mode subscription authorisation.
- **Status:** NOT RUN

### B9. Auto-renewal cancellation
- **Preconditions:** An active mandate.
- **Action:** Turn auto-renewal off.
- **Backend result:** Razorpay cancel at cycle end; mandate closed only after the provider confirms.
- **Entitlement:** Paid access continues to the paid-through date.
- **Audit event:** Mandate cancel result recorded with the provider status.
- **User-facing result:** Paid-through date stays on screen.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::15.`; `tests/db/provider-errors.test.mjs::R3.`; `tests/access/browser.py::t11d_turning_auto_renew_off_keeps_the_paid_through_date`)
- **Real provider needed:** Razorpay Test Mode cancel.
- **Status:** NOT RUN

### B10. Failed automatic renewal
- **Preconditions:** An active mandate; test charge that fails.
- **Action:** Let the next cycle charge fail.
- **Backend result:** No extension, no grace period, only a notice.
- **Entitlement:** Unchanged paid-through date; access ends at it.
- **Audit event:** Failed-renewal event recorded.
- **User-facing result:** Renewal-failed notice.
- **Local evidence:** Local automated evidence: PASS (`tests/db/billing-admin.test.mjs::18c.`)
- **Real provider needed:** Razorpay Test Mode failed charge.
- **Status:** NOT RUN

## C. Razorpay subscription (test mode)

### C1. Create subscription
- **Preconditions:** Test plan id.
- **Action:** Start auto-renew checkout.
- **Backend result:** One provider subscription, one local mandate.
- **Entitlement:** None until charged.
- **Audit event:** Mandate created with consent.
- **User-facing result:** Authorisation screen.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::14.`)
- **Real provider needed:** Razorpay Test Mode plan.
- **Status:** NOT RUN

### C2. First successful charge
- **Preconditions:** Authorised mandate.
- **Action:** Complete authorisation; the first charge happens.
- **Backend result:** subscription.charged applied once.
- **Entitlement:** One paid month.
- **Audit event:** payment_captured.
- **User-facing result:** Access opens.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::14c.`)
- **Real provider needed:** Razorpay Test Mode.
- **Status:** NOT RUN

### C3. Subsequent successful charge
- **Preconditions:** Active mandate, next cycle.
- **Action:** Let the second cycle charge.
- **Backend result:** Second period chained after the first.
- **Entitlement:** Expiry moves one month.
- **Audit event:** Second payment_captured.
- **User-facing result:** New paid-through date.
- **Local evidence:** Local automated evidence: PASS (`tests/db/billing-admin.test.mjs::18b.`; `tests/db/payment-atomicity.test.mjs::12.`)
- **Real provider needed:** Razorpay Test Mode renewals (accelerated).
- **Status:** NOT RUN

### C4. Failed charge
- **Preconditions:** Active mandate.
- **Action:** A charge fails.
- **Backend result:** No extension; notice only.
- **Entitlement:** Unchanged.
- **Audit event:** Failure event recorded.
- **User-facing result:** Notice.
- **Local evidence:** Local automated evidence: PASS (`tests/db/billing-admin.test.mjs::18c.`)
- **Real provider needed:** Razorpay Test Mode.
- **Status:** NOT RUN

### C5. Cancellation at cycle end
- **Preconditions:** Paid mandate.
- **Action:** Cancel auto-renewal.
- **Backend result:** cancel_at_cycle_end=1 accepted; local state follows.
- **Entitlement:** Paid until the cycle ends.
- **Audit event:** Cancel result recorded.
- **User-facing result:** Auto-renew off, access kept.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::15b.`; `tests/db/provider-errors.test.mjs::F7a.`)
- **Real provider needed:** Razorpay Test Mode.
- **Status:** NOT RUN

### C6. Already-cancelled subscription
- **Preconditions:** Provider says cancelled, we think live.
- **Action:** Cancel again.
- **Backend result:** The provider status is read and confirmed; recorded cancelled.
- **Entitlement:** Unchanged.
- **Audit event:** Mandate confirmed cancelled.
- **User-facing result:** Auto-renew off.
- **Local evidence:** Local automated evidence: PASS (`tests/db/checkout-mandates.test.mjs::15b.`; `tests/db/mandate-admin.test.mjs::M11.`)
- **Real provider needed:** Razorpay Test Mode (cancel twice).
- **Status:** NOT RUN

### C7. Unknown subscription ID
- **Preconditions:** A reference the provider does not know.
- **Action:** Verify / cancel it as administrator.
- **Backend result:** Recorded NOT FOUND, never cancelled; an administrator closes it in writing.
- **Entitlement:** Unchanged.
- **Audit event:** Admin audit with reason.
- **User-facing result:** Admin sees "not found at provider".
- **Local evidence:** Local automated evidence: PASS (`tests/db/mandate-admin.test.mjs::M4.`; `tests/db/mandate-admin.test.mjs::M11.`)
- **Real provider needed:** Razorpay Test Mode (a made-up id; confirms the real error shape).
- **Status:** NOT RUN

### C8. Provider timeout
- **Preconditions:** Any Razorpay call.
- **Action:** Make the call time out (network block).
- **Backend result:** Timeout is retryable: 502 with retryable, nothing recorded as done, nothing granted, no immediate cancel.
- **Entitlement:** Unchanged.
- **Audit event:** No success row.
- **User-facing result:** "Try again".
- **Local evidence:** Local automated evidence: PASS (`tests/db/provider-errors.test.mjs::F7d.`; `tests/db/provider-errors.test.mjs::F6.`; `tests/runtime/bundle-exec.test.mjs::F6: a Razorpay READ that times out`)
- **Real provider needed:** Staging with the egress to Razorpay blocked for a minute.
- **Status:** NOT RUN

### C9. Duplicate webhook
- **Preconditions:** A charged subscription.
- **Action:** Redeliver subscription.charged.
- **Backend result:** One period.
- **Entitlement:** Unchanged.
- **Audit event:** One event row.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/payment-atomicity.test.mjs::3.`; `tests/runtime/bundle-exec.test.mjs::F9: the same event delivered 6 times`)
- **Real provider needed:** Razorpay Test Mode redelivery.
- **Status:** NOT RUN

### C10. Refund / reversal event in test mode where supported
- **Preconditions:** A captured test payment.
- **Action:** Refund from the Razorpay test dashboard (not from CCU: CCU has no refund action).
- **Backend result:** Refund re-read from the provider; the month is reversed once.
- **Entitlement:** That month only is removed.
- **Audit event:** Reversal recorded with the provider refund id.
- **User-facing result:** Access follows the remaining months.
- **Local evidence:** Local automated evidence: PASS (`tests/db/reversals.test.mjs::4.`; `tests/db/reversal-integrity.test.mjs::duplicate refund events`)
- **Real provider needed:** Razorpay Test Mode dashboard refund.
- **Status:** NOT RUN

## D. Apple (Sandbox)

### D1. Sandbox purchase
- **Preconditions:** Staging store mode; Sandbox tester; app build.
- **Action:** Buy ccu_monthly; the app sends the transaction id.
- **Backend result:** verify-apple-transaction reads Apple's Sandbox API, verifies the chain, accepts only Sandbox here.
- **Entitlement:** Paid until the store expiry.
- **Audit event:** store order recorded, environment Sandbox.
- **User-facing result:** Access opens.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-environment.test.mjs::E10.`; `tests/db/apple-verification.test.mjs::A1.`)
- **Real provider needed:** Apple Sandbox + Apple root and OCSP.
- **Status:** NOT RUN

### D2. Sandbox renewal
- **Preconditions:** D1 done.
- **Action:** Wait for the accelerated sandbox renewal.
- **Backend result:** DID_RENEW prompts a re-read; the new order extends to the store expiry.
- **Entitlement:** Expiry follows Apple.
- **Audit event:** New store order.
- **User-facing result:** New paid-through date.
- **Local evidence:** Local automated evidence: PASS (`tests/db/apple-verification.test.mjs::B1.`; `tests/db/store-billing.test.mjs::3.`)
- **Real provider needed:** Apple Sandbox Server Notifications V2.
- **Status:** NOT RUN

### D3. Sandbox cancellation
- **Preconditions:** Active.
- **Action:** Cancel in the sandbox account.
- **Backend result:** Auto-renew off; access stays to the expiry.
- **Entitlement:** Unchanged until expiry.
- **Audit event:** Renewal-status event.
- **User-facing result:** Auto-renew off.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::2.`)
- **Real provider needed:** Apple Sandbox.
- **Status:** NOT RUN

### D4. Auto-renewal disabled
- **Preconditions:** Active.
- **Action:** DID_CHANGE_RENEWAL_STATUS.
- **Backend result:** State follows the store.
- **Entitlement:** Expiry kept.
- **Audit event:** Event recorded.
- **User-facing result:** Shows renewal off.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::2.`)
- **Real provider needed:** Apple Sandbox.
- **Status:** NOT RUN

### D5. Expired subscription
- **Preconditions:** Sandbox subscription lapsed.
- **Action:** EXPIRED notification.
- **Backend result:** Access ends once, one e-mail.
- **Entitlement:** None.
- **Audit event:** Expiry recorded.
- **User-facing result:** Subscribe screen.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::11.`)
- **Real provider needed:** Apple Sandbox.
- **Status:** NOT RUN

### D6. Duplicate notification
- **Preconditions:** Any notification.
- **Action:** Deliver it twice (and in parallel).
- **Backend result:** Applied once; the second is a duplicate or told to retry.
- **Entitlement:** Unchanged.
- **Audit event:** One event row.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::6.`; `tests/db/store-environment.test.mjs::F9a.`)
- **Real provider needed:** Apple Sandbox redelivery.
- **Status:** NOT RUN

### D7. Out-of-order notification
- **Preconditions:** Newer state applied.
- **Action:** Deliver an older event late.
- **Backend result:** The older event changes nothing.
- **Entitlement:** Unchanged.
- **Audit event:** Recorded as stale.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::7.`)
- **Real provider needed:** Apple Sandbox (hard to force: may stay a simulation).
- **Status:** NOT RUN

### D8. Invalid JWS
- **Preconditions:** Notification endpoint.
- **Action:** POST a tampered or unsigned payload.
- **Backend result:** 401 unauthorised; nothing recorded as processed.
- **Entitlement:** Unchanged.
- **Audit event:** apple_notification_rejected.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/apple-verification.test.mjs::B2.`; `tests/runtime/bundle-exec.test.mjs::a notification whose certificate chain`)
- **Real provider needed:** A hand-made request to the staging endpoint.
- **Status:** NOT RUN

### D9. Wrong bundle ID
- **Preconditions:** Signed data for another app.
- **Action:** Send it.
- **Backend result:** Refused (wrong_app).
- **Entitlement:** Unchanged.
- **Audit event:** Audit: verification failed.
- **User-facing result:** Error, nothing granted.
- **Local evidence:** Local automated evidence: PASS (`tests/db/apple-verification.test.mjs::A5.`)
- **Real provider needed:** Another app's sandbox data (or accept as simulated).
- **Status:** NOT RUN

### D10. Wrong environment
- **Preconditions:** Production data on staging, or Sandbox data on production.
- **Action:** Send it.
- **Backend result:** Refused by the store-mode policy.
- **Entitlement:** Unchanged.
- **Audit event:** store_env_rejections + audit.
- **User-facing result:** Error, nothing granted.
- **Local evidence:** Local automated evidence: PASS (`tests/db/apple-verification.test.mjs::A6.`; `tests/db/store-environment.test.mjs::E10.`)
- **Real provider needed:** Production data cannot be created in a sandbox: the check stays local.
- **Status:** NOT RUN

### D11. Revoked certificate
- **Preconditions:** A signing certificate Apple has revoked.
- **Action:** Verify data signed by it.
- **Backend result:** Refused certificate_status_failed, not retryable.
- **Entitlement:** None.
- **Audit event:** Verification failure audited.
- **User-facing result:** Error.
- **Local evidence:** Local automated evidence: PASS (`tests/db/apple-verification.test.mjs::C2.`; `tests/db/apple-hardening.test.mjs::Phase 2. revoked and unknown`)
- **Real provider needed:** Cannot be produced with Apple's real chain: stays a local/simulated test. The 5-minute cache can delay noticing.
- **Status:** NOT RUN

### D12. OCSP unavailable
- **Preconditions:** Apple's responder unreachable or slow.
- **Action:** Verify while it is blocked.
- **Backend result:** Retryable failure (503); nothing granted, nothing cached as good.
- **Entitlement:** Unchanged.
- **Audit event:** Retryable failure audited.
- **User-facing result:** "Try again".
- **Local evidence:** Local automated evidence: PASS (`tests/db/apple-verification.test.mjs::A11.`; `tests/db/apple-hardening.test.mjs::F2. a responder that never answers`; `tests/db/apple-hardening.test.mjs::Phase 2. an expired cached verdict`)
- **Real provider needed:** Staging with egress to Apple's OCSP host blocked.
- **Status:** NOT RUN

### D13. Sandbox purchase rejected by production configuration
- **Preconditions:** A PRODUCTION-mode database (a local or throw-away copy; never production data).
- **Action:** Present a Sandbox transaction.
- **Backend result:** Refused; nothing in any revenue ledger.
- **Entitlement:** None.
- **Audit event:** store_env_rejections + audit.
- **User-facing result:** Error.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-environment.test.mjs::E2.`; `tests/db/store-environment.test.mjs::E9.`; `tests/runtime/bundle-exec.test.mjs::F1: a production deployment only ever asks`)
- **Real provider needed:** No: run only against a disposable production-mode database, never real production.
- **Status:** NOT RUN

## E. Google Play (licence testers)

### E1. Licence-tester purchase
- **Preconditions:** Staging store mode; licence tester on a test track.
- **Action:** Buy ccu_monthly; the app sends the purchase token.
- **Backend result:** verify-google-purchase reads the purchase, checks product, account and order; classified Test.
- **Entitlement:** Paid until the store expiry.
- **Audit event:** store order, environment Test.
- **User-facing result:** Access opens.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-environment.test.mjs::E10.`; `tests/runtime/bundle-exec.test.mjs::verify: a real purchase for THIS account`)
- **Real provider needed:** Play Console test track.
- **Status:** NOT RUN

### E2. Test subscription renewal
- **Preconditions:** E1 done.
- **Action:** Wait for the accelerated renewal.
- **Backend result:** RTDN prompts a re-read; a new order extends to the store expiry; price from orders.get.
- **Entitlement:** Expiry follows Google.
- **Audit event:** New store order.
- **User-facing result:** New paid-through date.
- **Local evidence:** Local automated evidence: PASS (`tests/db/google-verification.test.mjs::G1.`; `tests/db/store-billing.test.mjs::3.`)
- **Real provider needed:** Play test renewals.
- **Status:** NOT RUN

### E3. Test subscription cancellation
- **Preconditions:** Active.
- **Action:** Cancel in Play.
- **Backend result:** State follows the store; access to the expiry.
- **Entitlement:** Unchanged until expiry.
- **Audit event:** Event recorded.
- **User-facing result:** Auto-renew off.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::1.`)
- **Real provider needed:** Play Console.
- **Status:** NOT RUN

### E4. Auto-renewal disabled
- **Preconditions:** Active.
- **Action:** Turn off auto-renew.
- **Backend result:** Recorded; access kept.
- **Entitlement:** Expiry kept.
- **Audit event:** Event recorded.
- **User-facing result:** Renewal off.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::1.`)
- **Real provider needed:** Play Console.
- **Status:** NOT RUN

### E5. Expired purchase
- **Preconditions:** Lapsed test subscription.
- **Action:** SUBSCRIPTION_EXPIRED.
- **Backend result:** Access ends once.
- **Entitlement:** None.
- **Audit event:** Expiry recorded.
- **User-facing result:** Subscribe screen.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::11.`; `tests/db/google-verification.test.mjs::G5.`)
- **Real provider needed:** Play test subscription lapse.
- **Status:** NOT RUN

### E6. Voided purchase
- **Preconditions:** A refunded/voided test order.
- **Action:** Void it in Play.
- **Backend result:** Reverses only that order; a newer valid order keeps access.
- **Entitlement:** Only that order's period removed.
- **Audit event:** Reversal with the order id.
- **User-facing result:** Access follows remaining orders.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::8.`; `tests/db/google-verification.test.mjs::D1.`)
- **Real provider needed:** Play Console refund (test).
- **Status:** NOT RUN

### E7. Duplicate notification
- **Preconditions:** Any RTDN.
- **Action:** Redeliver (and in parallel).
- **Backend result:** Applied once.
- **Entitlement:** Unchanged.
- **Audit event:** One event row.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::6.`; `tests/runtime/bundle-exec.test.mjs::notifications: an authorised push for a verified purchase is processed once`)
- **Real provider needed:** Pub/Sub redelivery.
- **Status:** NOT RUN

### E8. Out-of-order notification
- **Preconditions:** Newer state applied.
- **Action:** Deliver an older one late.
- **Backend result:** No change.
- **Entitlement:** Unchanged.
- **Audit event:** Recorded as stale.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-billing.test.mjs::7.`)
- **Real provider needed:** Hard to force at Google: may stay a simulation.
- **Status:** NOT RUN

### E9. Incorrect purchase token
- **Preconditions:** Verify endpoint.
- **Action:** Send a token Google does not know, and a malformed one.
- **Backend result:** Unknown: 404 purchase_not_found. Malformed: 400. Outage: 503, never "not found".
- **Entitlement:** None.
- **Audit event:** No order row.
- **User-facing result:** Error message.
- **Local evidence:** Local automated evidence: PASS (`tests/runtime/bundle-exec.test.mjs::F6/F8: Google timing out`; `tests/db/provider-errors.test.mjs::F8b.`)
- **Real provider needed:** Play API.
- **Status:** NOT RUN

### E10. Wrong account association
- **Preconditions:** Purchase made by account A.
- **Action:** Account B verifies the token.
- **Backend result:** 403 purchase_belongs_to_another_account.
- **Entitlement:** None for B.
- **Audit event:** No order for B.
- **User-facing result:** Error.
- **Local evidence:** Local automated evidence: PASS (`tests/db/google-verification.test.mjs::G4.`; `tests/db/store-billing.test.mjs::12.`)
- **Real provider needed:** Play + two staging accounts.
- **Status:** NOT RUN

### E11. Test purchase rejected by production configuration
- **Preconditions:** A PRODUCTION-mode database (disposable; never production data).
- **Action:** Present a licence-tester purchase.
- **Backend result:** Refused; no ledger or revenue row.
- **Entitlement:** None.
- **Audit event:** store_env_rejections + audit.
- **User-facing result:** Error.
- **Local evidence:** Local automated evidence: PASS (`tests/db/store-environment.test.mjs::E4.`; `tests/runtime/bundle-exec.test.mjs::F1: a licence-tester (test) purchase is refused`)
- **Real provider needed:** No: only against a disposable production-mode database.
- **Status:** NOT RUN

## F. Migration and existing customers

### F1. Existing paid account
- **Preconditions:** A copy of staging data shaped like production (anonymised; no real customers).
- **Action:** Run the migration.
- **Backend result:** Row kept; captured payments enter the ledger.
- **Entitlement:** Unchanged paid-through date.
- **Audit event:** Migration snapshot rows.
- **User-facing result:** No change visible.
- **Local evidence:** Local automated evidence: PASS (`tests/db/migration.test.mjs::existing production rows are kept`)
- **Real provider needed:** Staging database copy.
- **Status:** NOT RUN

### F2. Legacy auto-renew subscriber
- **Preconditions:** Legacy active mandate.
- **Action:** Run the migration.
- **Backend result:** Kept active and flagged to verify; never invented.
- **Entitlement:** Unchanged.
- **Audit event:** Flagged unverified.
- **User-facing result:** Auto-renew shown as before.
- **Local evidence:** Local automated evidence: PASS (`tests/db/legacy-backfill.test.mjs::5-7.`)
- **Real provider needed:** Razorpay Test Mode read for verification.
- **Status:** NOT RUN

### F3. Cancelled legacy mandate
- **Preconditions:** Cancelled legacy mandate.
- **Action:** Run the migration.
- **Backend result:** Stays cancelled.
- **Entitlement:** Unchanged.
- **Audit event:** None.
- **User-facing result:** Auto-renew off.
- **Local evidence:** Local automated evidence: PASS (`tests/db/legacy-backfill.test.mjs::5-7.`)
- **Real provider needed:** None: local data only.
- **Status:** NOT RUN

### F4. Unverified legacy mandate
- **Preconditions:** Legacy status unknown.
- **Action:** Migration, then administrator verify.
- **Backend result:** Stays unverified until the provider answers.
- **Entitlement:** Unchanged.
- **Audit event:** Admin audit with reason.
- **User-facing result:** Admin list shows it.
- **Local evidence:** Local automated evidence: PASS (`tests/db/mandate-admin.test.mjs::M9.`; `tests/db/mandate-admin.test.mjs::M2.`)
- **Real provider needed:** Razorpay Test Mode read.
- **Status:** NOT RUN

### F5. Existing grace-period account
- **Preconditions:** Legacy grace period.
- **Action:** Run the migration.
- **Backend result:** Original end date preserved; no new grace.
- **Entitlement:** Same as before.
- **Audit event:** None.
- **User-facing result:** Same.
- **Local evidence:** Local automated evidence: PASS (`tests/db/legacy-backfill.test.mjs::10.`)
- **Real provider needed:** None: local data only.
- **Status:** NOT RUN

### F6. Existing operator-adjusted expiry
- **Preconditions:** Operator extended or shortened an expiry.
- **Action:** Run the migration.
- **Backend result:** Later date kept; earlier date never auto-extended; report notes it.
- **Entitlement:** The operator's date.
- **Audit event:** Report row.
- **User-facing result:** Same.
- **Local evidence:** Local automated evidence: PASS (`tests/db/legacy-backfill.test.mjs::9.`)
- **Real provider needed:** None: local data only.
- **Status:** NOT RUN

### F7. Historical multiple payments
- **Preconditions:** Several months paid.
- **Action:** Run the migration.
- **Backend result:** Ledger rebuilt in order.
- **Entitlement:** Same paid-through date.
- **Audit event:** Ledger rows.
- **User-facing result:** Same.
- **Local evidence:** Local automated evidence: PASS (`tests/db/migration.test.mjs::existing production rows are kept`; `tests/db/payment-atomicity.test.mjs::12.`)
- **Real provider needed:** None: local data only.
- **Status:** NOT RUN

### F8. Duplicate historical records
- **Preconditions:** Two rows for one account/payment.
- **Action:** Run the migration.
- **Backend result:** The migration refuses with a clear message and changes nothing (or de-duplicates by provider id).
- **Entitlement:** Unchanged.
- **Audit event:** None.
- **User-facing result:** Error before any change.
- **Local evidence:** Local automated evidence: PASS (`tests/db/migration.test.mjs::if one account already has two website subscription rows`)
- **Real provider needed:** None: local data only.
- **Status:** NOT RUN

### F9. Migration rerun
- **Preconditions:** Migration applied.
- **Action:** Run it again.
- **Backend result:** Nothing changes; the first snapshot is kept.
- **Entitlement:** Unchanged.
- **Audit event:** None new.
- **User-facing result:** None.
- **Local evidence:** Local automated evidence: PASS (`tests/db/migration.test.mjs::running the migration a second time`; `tests/db/legacy-backfill.test.mjs::8.`)
- **Real provider needed:** Staging database.
- **Status:** NOT RUN

### F10. Recovery of captured-but-unapplied payment
- **Preconditions:** Provider-captured payment never applied.
- **Action:** Webhook retry, or administrator reconcile.
- **Backend result:** Applied once.
- **Entitlement:** Access granted for the captured month.
- **Audit event:** Reconcile audit with reason.
- **User-facing result:** Access appears.
- **Local evidence:** Local automated evidence: PASS (`tests/db/payment-atomicity.test.mjs::2.`; `tests/db/payment-atomicity.test.mjs::2b.`; `tests/admin-ui/browser.py::h1_payment_recovery`)
- **Real provider needed:** Razorpay Test Mode payment + staging.
- **Status:** NOT RUN
