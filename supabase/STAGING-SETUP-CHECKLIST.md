# Staging setup checklist

Companion to `STAGING-GUIDE.md` (rules, secret names, gates). Work top to bottom; do not start an integration until the one it depends on is checked and its **evidence** exists. Placeholders look like `<STAGING_PROJECT_REF>`. **Never put a real secret in this file, in a ticket, in chat, or in the repository**: set secrets in the staging project's secret store or your own shell.

**Current state: every box below is unchecked. Nothing here exists yet. Status of every integration: BLOCKED.**

Stop rule: if an item cannot be verified, stop at that integration and write down what is missing. A failed or unverifiable gate blocks all provider testing. An `--offline` gate run is never a clearance.

## 1. Separate Supabase staging project
- [ ] Create a NEW project, name it clearly (e.g. `ccu-staging`); note its 20-letter reference as `<STAGING_PROJECT_REF>`. Record the production reference as `<PRODUCTION_PROJECT_REF>` (only so the gates can refuse it).
- [ ] A named person re-types `<STAGING_PROJECT_REF>` as the confirmation (`CCU_STAGING_CONFIRMED_REF`, `CCU_STAGING_CONFIRMED_BY`).
- [ ] The staging project has no production data and no production users; its Auth is empty or holds test accounts only.
- Evidence: gate 1, gate 2, gate 10 PASS.

## 2. Staging-only database and migrations
- [ ] Run `supabase/sql/ccu-access-migration.sql`, then `ccu-payment-integrity-migration.sql`, then `ccu-premium-bucket.sql` and `beta-access-hardening.sql` (the same order as production would get them) in the STAGING SQL editor only.
- [ ] `update public.ccu_deployment set store_mode = 'staging' where id;` (SQL only).
- [ ] Verify with the gate script, not by eye: `ccu_store_mode()` returns `staging`; `ccu_store_env_allowed('Production')` is false; `('Sandbox')` is true.
- Evidence: gate 3 and gate 8 PASS.

## 3. Staging-only Edge Function secrets (names only; values come from the sources in `STAGING-GUIDE.md` section 2)
- [ ] `TRIAL_PEPPER` (new random 40+ characters, not the production value)
- [ ] `ADMIN_EMAILS` (a test administrator on the test e-mail domain), `ALLOWED_ORIGINS` (the staging origin only; an optional second site goes in `ALLOWED_ORIGINS_2`)
- [ ] `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_PLAN_ID`
- [ ] `GOOGLE_PACKAGE_NAME`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_PRODUCT_ID`, `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT`
- [ ] `APPLE_BUNDLE_ID`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_PRODUCT_ID` (leave `APPLE_ENVIRONMENTS` unset; if set it must be exactly `Sandbox`)
- [ ] `BREVO_API_KEY`, `MAIL_FROM`: leave UNSET (no mail) or set to the test-only sink account
- [ ] No value is copied from the production project, including the service-role key.
- [ ] Deploy the bundled functions (`supabase/functions-bundled/*.ts`; paste `admin-beta` and `delete-account`) to the staging project.

## 4. Razorpay Test Mode
- [ ] Dashboard switched to **Test Mode**; key id starts `rzp_test_`.
- [ ] A test plan, Rs 580, monthly -> `plan_<TEST_PLAN_ID>`.
- [ ] A test-mode webhook to `https://<STAGING_PROJECT_REF>.supabase.co/functions/v1/payment-webhook` with a NEW secret; events: payment, subscription, refund, dispute.
- Evidence: gate 4 and gate 5 PASS; `node tests/sandbox/razorpay-testmode-probe.mjs` (refuses non-test keys) output saved in `tests/sandbox/out/`.

## 5. Apple Sandbox and App Store Connect
- [ ] An app record with bundle id `<APPLE_BUNDLE_ID>` and an auto-renewable subscription `ccu_monthly`.
- [ ] An in-app purchase API key (issuer `<APPLE_ISSUER_ID>`, key `<APPLE_KEY_ID>`); the `.p8` stays in the staging secret store only.
- [ ] Sandbox tester account(s) (Users and Access > Sandbox) on the test e-mail domain; never a personal or customer Apple ID.
- [ ] Sandbox Server Notifications V2 URL = `https://<STAGING_PROJECT_REF>.supabase.co/functions/v1/apple-notifications`.
- [ ] Probe P1 `tests/sandbox/apple-live-readonly.mjs` run and saved; log line `apple verification backend: official|pure` read from the staging function after the first verify call (decides which implementation Supabase's hosted runtime uses).
- Evidence: gate 6 PASS and gate 3 (store mode staging).

## 6. Google Play test track, service account and licence testers
- [ ] An app (`<GOOGLE_PACKAGE_NAME>`) on an internal or closed test track, subscription `ccu_monthly`.
- [ ] A service account with Play Developer API access (key JSON goes to the staging secret store only).
- [ ] Only your own test accounts added under Play Console > Settings > License testing; confirm in the console, then set `CCU_GOOGLE_LICENSE_TESTER_CONFIRMED=yes` in your shell.
- Evidence: gate 7 PASS; probe P4 saved.

## 7. Google Pub/Sub test notifications
- [ ] A topic `<TOPIC>`; `google-play-developer-notifications@system.gserviceaccount.com` has publish rights.
- [ ] A **push** subscription to `https://<STAGING_PROJECT_REF>.supabase.co/functions/v1/google-play-notifications`, authenticated with a service account; its audience and service account set as `GOOGLE_PUBSUB_AUDIENCE` / `GOOGLE_PUBSUB_SERVICE_ACCOUNT`.
- [ ] Play Console real-time developer notifications point at `<TOPIC>` for the TEST app only.
- Evidence: a test notification reaches the staging function and is recorded once (scenario E7).

## 8. Staging e-mail domain and mail sink
- [ ] A test domain `<TEST_EMAIL_DOMAIN>` that you control; every staging account uses it (`CCU_STAGING_TEST_EMAIL_DOMAIN`).
- [ ] Either mail is OFF (`CCU_STAGING_MAIL=disabled`, no `BREVO_API_KEY`) or a sink mailbox receives everything (`CCU_STAGING_MAIL=sink`, a test-only mail account).
- [ ] Supabase Auth mail in staging also goes to the sink or is disabled.
- Evidence: gate 9 PASS; gate 10 PASS (no account outside the test domain).

## 9. Native iOS and Android test builds
- [ ] The repository has no native app. A build is needed that starts a store purchase and sends the transaction id / purchase token to `verify-apple-transaction` / `verify-google-purchase` (`supabase/NATIVE-BILLING.md`).
- [ ] iOS: TestFlight or a development build signed for the Sandbox; Android: installed from the test track by a licence tester.
- [ ] The builds point at `https://<STAGING_PROJECT_REF>.supabase.co` only.
- Evidence: a Sandbox / test purchase reaches the staging function (scenarios D1, E1).

## 10. Before the first scenario
- [ ] `node tests/sandbox/staging-gates.mjs` prints ALL GATES PASSED (all 10, including the online gates 3, 8, 10).
- [ ] Probes P1 to P5 done and attached.
- [ ] Then run `STAGING-TEST-MATRIX.md`, and record each result in `scripts/staging-results.json` (id, status, actual, evidence, redacted logs) and regenerate `STAGING-RUN-RESULTS.md`.

## Do not
- Connect a Supabase, Razorpay or other connector that is signed in to a PRODUCTION account to an assistant session for this work.
- Treat a project as staging because its name or URL says so.
- Copy production secrets, data, mandates or customers into staging.
