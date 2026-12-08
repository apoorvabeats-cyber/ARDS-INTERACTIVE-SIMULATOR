# Staging guide (Apple Sandbox, Google licence testers, Razorpay test mode, a separate Supabase project)

**Status: not validated.** No staging project, Razorpay test keys, Apple Sandbox tester, Google licence tester or sandbox app build exists yet. Nothing in `STAGING-TEST-MATRIX.md` has been run against one. This guide says how to set staging up safely and what to check before any external test. It is not a claim that the application is ready for production.

Related: `STAGING-SETUP-CHECKLIST.md` (the step-by-step setup, every box unchecked), `STAGING-TEST-MATRIX.md` (the plan), `STAGING-RUN-RESULTS.md` (the record of what was actually run: currently every scenario BLOCKED, 0 PASS).

## 0. Rules

1. **Staging is a separate Supabase project that you create for this purpose.** A project is not staging because its name says "staging". It is staging only when all of the following agree (this is what `tests/sandbox/staging-gates.mjs` checks): the project reference you declared as staging is the one in `SUPABASE_URL`; it differs from the production reference; a named person re-typed the reference; and the database itself reports `ccu_store_mode() = 'staging'`.
2. **No production secret ever goes into staging**, and no production data. Create new keys in every provider's test/sandbox mode. Do not copy the production project's secrets, service-role key, webhook secrets, Razorpay keys, Google service account or Apple key.
3. **Secrets are set in the staging project's secrets store (dashboard, or `supabase secrets set` from your shell) and never written to a file in the repository, a ticket or a chat.** This guide lists secret **names** only. `.env.staging*` is git-ignored as a second line of defence.
4. **Staging mail must not reach customers**: either send no mail (do not set `BREVO_API_KEY`) or use a test-only mail account and a test e-mail domain.
5. No live Razorpay key, no real purchase, no real refund, no cancellation of any real customer's mandate. CCU has no refund action: a refund in a test is made in the provider's own test dashboard.
6. If any gate or condition is uncertain, **stop and report**; do not continue.
7. The price (Rs 580 a month), the 15-minute trial, the beta rules and the no-voluntary-refund policy do not change for testing. Use the providers' accelerated sandbox renewals instead.

## 1. Create the staging project

1. Create a new Supabase project (name it clearly, e.g. `ccu-staging`). Note its 20-letter reference.
2. In its SQL editor run `supabase/sql/ccu-payment-integrity-migration.sql` (and the earlier access setup SQL your production history needed, in the same order).
3. Mark it staging with SQL, only there:
   `update public.ccu_deployment set store_mode = 'staging' where id;`
   Production keeps the default (`production`), which accepts only Production store transactions. A staging database accepts only Sandbox and Test store transactions. This setting can be changed only with SQL, never through an API or a browser.
4. Deploy the **bundled** functions (`supabase/functions-bundled/*.ts`; `admin-beta` and `delete-account` by paste, as in production) to the staging project exactly as production would get them.
5. Set `ALLOWED_ORIGINS` to the staging web origin only (a second site, such as the sandbox payment page, goes in `ALLOWED_ORIGINS_2`, one address per secret), and `ADMIN_EMAILS` to a test administrator on the test e-mail domain.

## 2. Secrets (names only) and where they come from

| Secret name | Staging value comes from |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SECRET_KEYS`) | the staging project (set by Supabase) |
| `TRIAL_PEPPER` | a NEW random string (40+ chars), not the production one |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Razorpay Dashboard in **Test Mode** (`rzp_test_` key id) |
| `RAZORPAY_WEBHOOK_SECRET` | a new secret you choose for the **test-mode** webhook that points at the staging `payment-webhook` |
| `RAZORPAY_PLAN_ID` | a test-mode plan, Rs 580, monthly |
| `GOOGLE_PACKAGE_NAME`, `GOOGLE_SERVICE_ACCOUNT_JSON` | Play Console / Google Cloud: a service account with Play API access for the test app |
| `GOOGLE_PRODUCT_ID` | `ccu_monthly` (default) |
| `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT` | a Pub/Sub push subscription to the **staging** `google-play-notifications` URL |
| `APPLE_BUNDLE_ID`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_PRODUCT_ID` | App Store Connect (an in-app purchase key); the subscription `ccu_monthly` |
| `APPLE_APP_ID` | the app's numeric id (needed for Production only; harmless in Sandbox) |
| `APPLE_ENVIRONMENTS` | leave **unset** (the database decides). If you set it on staging it must be exactly `Sandbox`. |
| `APPLE_ONLINE_CHECKS` | leave on (certificate revocation is checked) |
| `BREVO_API_KEY`, `MAIL_FROM` | **leave unset** (no mail), or a test-only mail account (sink) |

## 3. Provider sandboxes

- **Razorpay:** Test Mode only. Create the plan and the webhook (events: subscription, payment, refund, dispute) in Test Mode. The probes in `tests/sandbox` refuse a non-`rzp_test_` key.
- **Apple Sandbox:** create Sandbox Apple IDs in App Store Connect (Users and Access > Sandbox). Set the **sandbox** Server Notifications V2 URL to the staging `apple-notifications`. The staging database accepts Sandbox only; a Production transaction is refused and audited.
- **Google Play:** an app on an internal/closed test track with subscription `ccu_monthly`; add only your own test accounts as **licence testers** (Play Console > Settings > License testing). Purchases by licence testers are classified Test; the staging database accepts Test and Sandbox only.
- A native app build is needed to start a store purchase; there is none in this repository, so store scenarios D1-D5 and E1-E5 need one.

## 4. Safety gates (run before every external test session)

```
export STAGING_PROJECT_REF=...        PRODUCTION_PROJECT_REF=...
export CCU_STAGING_CONFIRMED_REF=...  CCU_STAGING_CONFIRMED_BY="name"
export CCU_STAGING_TEST_EMAIL_DOMAIN=...   CCU_STAGING_MAIL=disabled   # or sink
export CCU_STAGING_WEBHOOK_URLS="https://<ref>.supabase.co/functions/v1/payment-webhook,..."
export CCU_GOOGLE_LICENSE_TESTER_CONFIRMED=yes
# the staging secrets of section 2 come from your own shell or secret store
node tests/sandbox/staging-gates.mjs --offline   # reads the environment only
node tests/sandbox/staging-gates.mjs             # adds three read-only database calls
```

| Gate | What it checks |
|---|---|
| 1 | Supabase project reference: declared staging, differs from production, confirmed by a named person |
| 2 | API base URL is the staging project's own https address |
| 3 | The database says it is staging (`ccu_store_mode() = 'staging'`) |
| 4 | Payment credentials are test credentials (`rzp_test_`, never `rzp_live_`) |
| 5 | Webhook endpoints are under the staging project |
| 6 | Apple environment is Sandbox |
| 7 | The Google account is a licence tester (your confirmation) |
| 8 | A test transaction cannot be recorded as Production (the database refuses it) |
| 9 | Staging e-mail cannot reach customers |
| 10 | No production customer data: every account is on the test e-mail domain |

Any failure means **do not run an external test**. An `--offline` run is never a clearance. The script prints gate names and pass/fail only, never a secret, key, token or e-mail address.

## 5. Read-only probes, then the matrix

1. Run the probes in `SANDBOX-TEST-MATRIX.md` section 2 (P1-P5) first; they change nothing.
2. Work through `STAGING-TEST-MATRIX.md` (62 scenarios, A-F). Record PASS/FAIL, the date, the staging commit and who ran it. Every scenario is currently **NOT RUN**.
3. Scenarios that cannot be produced with a real provider (a certificate Apple has revoked, Production data on a Sandbox project, an out-of-order notification) stay local or simulated. The matrix says so for each.

## 6. Things to know before testing

- **Labels inside staging.** A website payment made with Razorpay test keys is labelled `Production` inside the staging database (website payments have no separate environment). That label does not mean production: the project, keys and gate 1 are what make it staging.
- **Certificate revocation delay (Apple).** A good certificate-status (OCSP) answer is cached for at most **5 minutes** and never past its own `nextUpdate` or either certificate's end of validity. Revoked, unknown, malformed, unreachable and expired answers are **never** cached as good. So a certificate Apple revokes can still be accepted for up to 5 minutes plus Apple's own responder delay; revocation of the chain does not undo a purchase that was already verified (a refund or revocation reaches us as an Apple notification and reverses that order). Do not shorten or lengthen the cache without reporting the effect first. The policy is frozen in code and tested (`tests/db/apple-hardening.test.mjs`, "Phase 2").
- **Retries.** Timeouts and provider outages answer 502/503 with `retryable` and never grant, never mark "not found" and never cancel immediately; the provider's own redelivery (Razorpay, Pub/Sub, Apple) is what retries. See `README-access.md`.
- **Logs.** Function logs carry ids, status codes and error categories only; they contain no e-mail addresses, tokens or payloads (`_shared/logsafe.mjs`, `tests/access/log-privacy.test.mjs`). Administrative actions are written to `access_audit_log` with the acting administrator id and the target id.

## 7. What is missing today (nothing below exists in this environment)

1. A staging Supabase project (reference, service key) and its confirmed identity.
2. Razorpay Test Mode keys, a test plan, and a test webhook.
3. An Apple Sandbox tester and an App Store Connect in-app purchase key and `ccu_monthly` subscription.
4. A Google Play test track, a service account, licence testers and a Pub/Sub push subscription.
5. A native app build that starts a store purchase.
6. A test e-mail domain and a mail sink, or an agreement that staging sends no mail.
