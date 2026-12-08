# Critical Care Universe: access, trial, beta and subscription

Everything here is written so it can be done from an iPhone in Safari (Supabase dashboard, Razorpay dashboard, GitHub). Nothing in this branch changes the live site until you merge it and complete the steps below. Do the steps in order.

## What the system does

One server-side decision, in this order, for every signed-in account:

1. **Paid**: a verified, unexpired subscription (website payment, Google Play, or App Store).
2. **Beta**: the beta programme is active and the account is allowed (open to everyone, or only selected doctors).
3. **Free trial**: 900 seconds (15 minutes) of use, once per account, counted on the server.
4. **None**: the subscription screen.

The browser never decides. It asks `get-entitlement`, shows the answer, and keeps the trial clock moving with heartbeats.

**Trial.** It starts on the first real tap (not a script's click) of any button on the Home screen, in both the startup Home and the six-tab shell Home. It does not start on launch, logo, login, legal acknowledgement, Home appearing, a refresh, a page guard loading, a simulator opened by its address, or a shell tab restored by a link. A simulator opened by its address while the trial has not started sends the person to Home; the shell restored on another tab shows a "Go to Home" card. A trial that was started earlier resumes counting when the person returns (that is the same trial, not a new one). If the server cannot be reached for about 50 seconds the trial screen locks until it answers, so time offline is not free. It pauses when the app goes to the background, you sign out, or the page closes, and it resumes on the next login. It survives refresh, cleared storage and a new device because the clock is stored per account in the database. Deleting an account and registering again with the same email does not give a new trial (the email is kept only as a keyed hash).

**Plan.** One plan, `CCU_MONTHLY`, Rs 580 per month. Two ways to pay: a one-time payment for one month (default), or automatic renewal (off by default, needs its own consent tick).

## Files

| What | Where |
|---|---|
| Database migration | `supabase/sql/ccu-access-migration.sql` |
| Edge Functions (source) | `supabase/functions/<name>/index.ts` and `supabase/functions/_shared/` |
| Edge Functions (paste-ready, one file each) | `supabase/functions-bundled/<name>.ts` |
| Rebuild the bundles | `node scripts/bundle-edge-functions.mjs` (`--check` verifies they are current) |
| Browser code | `critical-care-universe/auth/access.js`, `guard.js`, `gate.js` |
| Admin page | `critical-care-universe/admin/` |
| Subscription terms page | `critical-care-universe/legal/subscription.html` (have a lawyer review it) |
| Content exposure report | `supabase/ACCESS-CONTENT-AUDIT.md` (`node scripts/audit-premium-assets.mjs`) |
| Tests | `supabase/functions/_shared/access.test.mjs`, `tests/access/static.test.mjs`, `tests/access/browser.py` |

## Part 1: Supabase

### 1.1 Run the migration
Supabase > SQL Editor > New query. Paste all of `supabase/sql/ccu-access-migration.sql` and run it. It is safe to run twice. It creates `ccu_config`, `user_trials`, `trial_email_ledger`, `user_subscriptions`, `payment_transactions`, `payment_events`, `access_audit_log`, and adds `beta_selected` to `beta_access`. Row-level security is on for all of them; a signed-in browser can only read its own rows, and cannot write to any of them. Existing `beta_access` rows and approvals are untouched.

### 1.2 Secrets
Supabase > Edge Functions > Secrets. Already set for the beta system: `ADMIN_EMAILS`, `ALLOWED_ORIGINS`. To allow a second site at the same time, put its address in its own secret `ALLOWED_ORIGINS_2` (then `_3`, `_4`); keep one address per secret rather than a comma-joined value. Add:

| Secret | Value | Needed for |
|---|---|---|
| `TRIAL_PEPPER` | a long random string (40+ characters). Never change it afterwards. | trial email ledger (required) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | from Razorpay (test keys first) | website payments |
| `RAZORPAY_WEBHOOK_SECRET` | the secret you choose in Razorpay > Webhooks | webhook verification |
| `RAZORPAY_PLAN_ID` | the plan id from Razorpay (only for auto-renew) | auto-renew |
| `RECEIPT_SELLER_NAME`, `RECEIPT_SELLER_ADDRESS`, `RECEIPT_SELLER_GSTIN` | your legal details | receipts |
| `BREVO_API_KEY`, `MAIL_FROM` | Brevo key and a verified sender | payment emails (optional; without them nothing is emailed) |
| `GOOGLE_PACKAGE_NAME`, `GOOGLE_SERVICE_ACCOUNT_JSON` | Play Console | Google Play |
| `GOOGLE_PRODUCT_ID`, `APPLE_PRODUCT_ID` | optional; default `ccu_monthly` (Google allows lowercase ids only) | store product ids |
| `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT` | Pub/Sub push settings | Play notifications |
| `APPLE_BUNDLE_ID`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | App Store Connect | Apple |
| `APPLE_APP_ID` | the numeric App Store id of the app (App Store Connect > App Information > Apple ID). **Required for Production**: without it Production notifications and transactions are refused. | Apple verification |
| `APPLE_ENVIRONMENTS` | optional; the DATABASE decides (`ccu_deployment.store_mode`): `production` accepts `Production` only, `staging` accepts `Sandbox` only. This setting can only confirm that policy, never widen it; a mismatch or an unknown name makes verification fail closed. Default `Production`. Xcode and local-testing signed data are always refused. | Apple verification |
| `APPLE_ONLINE_CHECKS` | optional, default on: Apple's certificates are also checked for revocation (OCSP). Leave on; set `false` only to diagnose a network problem. | Apple verification |
| `PREMIUM_BUCKET` | optional, default `ccu-premium` | protected files |

Never put any of these in the repository or in chat. Functions whose secrets are missing answer "not configured"; they do not guess.

### 1.3 Deploy the Edge Functions
For each file in `supabase/functions-bundled/` (18 files): Supabase > Edge Functions > Deploy a new function > Via Editor. Name it exactly as the file, paste the file, deploy. Then open the function's settings and **turn Verify JWT off**. Each function checks the caller itself (`getUser`), and the three webhook functions check a signature instead.

Also redeploy the two changed older functions, `admin-beta` and `delete-account` (their files are in `supabase/functions/`, already single-file).

| Function | Who calls it | Checks |
|---|---|---|
| get-entitlement, get-trial-status, start-trial, heartbeat-trial, pause-trial | the app | signed-in user |
| create-payment-order, verify-payment, get-payment-status, get-payment-history, get-receipt, cancel-auto-renew | the app | signed-in user |
| verify-google-purchase, verify-apple-transaction | the app | signed-in user, then the store's own API |
| get-asset-url | the app (wired to the 15 procedure videos) | signed-in user with access; a trial must be running |
| admin-access | admin page | caller email is in `ADMIN_EMAILS` |
| payment-webhook | Razorpay | HMAC signature of the raw body |
| google-play-notifications | Google Pub/Sub | Google-signed token |
| apple-notifications | Apple | re-reads state from Apple; payload is never trusted |

Do not deploy over the live project until you have approved the branch. If you want a rehearsal first, create a second free Supabase project, run the same steps there, and point a test copy of `auth/config.js` at it.

### 1.4 Admin
Your email must be in `ADMIN_EMAILS`. Open `/admin/` on the site. Tabs: Overview, Beta doctors, Beta programme, Free trials, Payments. An administrator cannot change their own access (so an account cannot approve itself); use SQL or another admin for that.

### 1.5 Ending the beta
Admin > Beta programme: switch the programme off, or set an end date and the announcement text. The default text is the one in your brief, with the date filled in. Ending the beta does not delete any approval record; those people simply fall back to the trial and subscription screen. You can set access mode to open, selected, or closed at any time.

## Part 2: Razorpay (website payments)

1. **Merchant account and KYC.** razorpay.com > Sign up. Complete KYC as a business or as an individual/proprietor (PAN, Aadhaar or business documents, address proof). Razorpay will ask what you sell: online medical education subscription. Add a bank account in your name or your business's name; Razorpay verifies it with a small deposit or penny drop. Live keys are issued only after KYC approval. You have to do this yourself.
2. **Website details.** Razorpay's review needs a live site with pricing, terms, privacy policy, a refund or no-refund policy and contact details. The site already has privacy, support and the subscription terms (`legal/subscription.html`), which state that subscription payments are non-refundable except where a refund or reversal is required by law, payment-provider rules or app-store policies. Have a lawyer check that wording before submitting.
3. **Test mode first.** Dashboard toggle to Test mode > Account & Settings > API keys > generate. Put the test key id and secret in the secrets above. Test with Razorpay's published test card and UPI ids; nothing is charged.
4. **Webhook.** Settings > Webhooks > Add: URL `https://<project-ref>.supabase.co/functions/v1/payment-webhook`, a secret of your choosing (also set as `RAZORPAY_WEBHOOK_SECRET`), events (use the dashboard's own names; these are the ones the code handles): `payment.captured`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed`, `payment.dispute.created`, `payment.dispute.won`, `payment.dispute.lost`, `payment.dispute.closed`, `payment.dispute.under_review`, `payment.dispute.action_required`, `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed`
5. **Auto-renew plan.** Subscriptions > Plans > Create: monthly, amount Rs 580. Copy the plan id into `RAZORPAY_PLAN_ID`. Auto-renew needs Razorpay Subscriptions enabled for your account; for card recurring payments, RBI rules require the customer to authorise each mandate, which Razorpay Checkout handles.
6. **Go live.** After KYC: switch to live keys, replace the three Razorpay secrets, create the live webhook and live plan (test objects do not carry over), and make one real Rs 580 payment yourself to confirm access switches on. The app has no refund button. If a refund or reversal is required (a duplicate or erroneous charge, a legal or provider requirement), issue it in the Razorpay dashboard; the `refund.*` webhook then records it here and ends access linked to that payment.

How payment is protected: the amount is set on the server; the checkout signature is verified with HMAC-SHA256; the payment is fetched from Razorpay again and its amount, currency and status are checked; each webhook delivery and each payment is recorded once, so repeats change nothing; access is granted only after verification, never on the browser's word. Refunds are issued to the original payment through Razorpay from the admin page.

## Part 3: Google Play (Android)

You need a Google Play developer account (one-time fee) and an Android build of the app (the project uses Capacitor; the Android wrapper is a separate piece of work).

1. Play Console > your app > Monetise > Products > Subscriptions > Create: product id `ccu_monthly` (lowercase), base plan monthly auto-renewing, price Rs 580.
2. Create a Google Cloud service account with Play Developer API access; Play Console > Setup > API access > grant it "View financial data" and "Manage orders and subscriptions". Put its JSON in `GOOGLE_SERVICE_ACCOUNT_JSON` and your package name in `GOOGLE_PACKAGE_NAME`.
3. Real-time notifications: create a Pub/Sub topic, give `google-play-developer-notifications@system.gserviceaccount.com` publish rights, create a **push** subscription to the `google-play-notifications` function URL with a service account and audience; set `GOOGLE_PUBSUB_AUDIENCE` and `GOOGLE_PUBSUB_SERVICE_ACCOUNT` to match. In Play Console > Monetisation setup, set the topic name.
4. Test with licence testers and an internal test track before release.

### The native purchase bridge (not built)
**Native billing is not complete.** The server side is done and tested with fixtures. There is no native app project and no billing plugin in this repository. The full audit, the exact contract (`window.CCU_NATIVE_BILLING`, with `accountId` binding and `purchased`/`pending`/`cancelled` results) and everything that needs a native build environment, developer credentials or store configuration are in `supabase/NATIVE-BILLING.md`. Until a plugin exists the store app shows "In-app purchase is being set up and is not available in this build yet." and offers no purchase.

Note: store rules for apps that unlock digital content generally require the store's billing in the store-distributed apps. Keep website payment (Razorpay) for the website only.

**Store billing rules (tested with fake Google responses on a real database, not against Google).** The store decides the period and the price. The server records each order (`store_periods`) with the **store's own expiry, price and currency**, never the website's Rs 580 and never the website's month rule. A voided purchase or a revocation reverses only that order; a newer valid order keeps access. Auto-renew off from the store keeps access to the store's expiry. Duplicate and out-of-order notifications change nothing. See `supabase/MIGRATION-payment-integrity.md` section 9 for what is not verified.

## Part 4: App Store (iOS)

1. App Store Connect > your app > Subscriptions > create a group and an auto-renewable subscription `ccu_monthly`, Rs 580 (pick the closest price tier), 1 month.
2. Users and Access > Integrations > In-App Purchase: generate a key. Note the Issuer ID and Key ID; download the `.p8` once. Set `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (the file's text), `APPLE_BUNDLE_ID`.
3. App Information > App Store Server Notifications: set the production and sandbox URL to the `apple-notifications` function, version 2.
4. Test with Sandbox testers **on a staging deployment only**. The database's store mode decides (`ccu_deployment.store_mode`, changed only with SQL by an administrator): a production deployment asks Apple's production host only and refuses Sandbox data; a staging deployment asks the sandbox host only and refuses Production data. There is no fallback from one to the other.
5. **Verification.** Every signed Apple value (a notification, a transaction, a renewal record, whether it arrived by notification or from Apple's API) is checked with Apple's official library: certificate chain to **Apple Root CA G3 (pinned in the code by its SHA-256 fingerprint; there is nothing to configure)**, signature, revocation status, bundle id, app id and environment. A notification that fails verification is refused with 401, changes nothing and is written to the audit log; if Apple's certificate status cannot be checked the function answers 500 so Apple delivers again; the app's own verify call answers 502 (data could not be verified) or 503 (try again) and grants nothing. Even a verified notification only prompts a re-read: access follows the state read from Apple's API. **Runtime.** Supabase's hosted Edge Runtime is compatible with Deno 2.1.4, where the official library cannot run (Node's `X509Certificate` is incomplete there, so every check would fail closed). The function therefore probes the runtime at start-up and uses the official library where it works, otherwise an equivalent pure-JavaScript verifier (`_shared/applepure.mjs`, same checks, tested against the official library: `tests/db/apple-differential.test.mjs`), and answers "not configured" (503) if neither can run. It logs `apple verification backend: official|pure`. Both have been run under real Deno binaries (2.1.4 and 2.9.6) against real OpenSSL OCSP responders (`tests/runtime/README.md`); neither has been run against Apple's real certificates or OCSP service, or in Supabase's hosted runtime itself. Do that in the Sandbox before launch (`tests/sandbox/apple-live-readonly.mjs`, `SANDBOX-TEST-MATRIX.md`).

## Part 5: Protected content (private storage, partly wired)

GitHub Pages cannot protect files; the page guards only hide pages. Two reports list what is public: `supabase/ACCESS-CONTENT-AUDIT.md` (counts) and `supabase/ACCESS-PUBLIC-ASSETS.md` (every premium file that is public today, with its size). `supabase/asset-inventory.csv` classifies all files. Regenerate with `node scripts/audit-premium-assets.mjs --write supabase/ACCESS-CONTENT-AUDIT.md` and `node scripts/audit-premium-assets.mjs --inventory`.

What is wired: the 15 procedure videos in the Living Command video wall. When one is played the page asks `get-asset-url` for a signed link that lasts 60 seconds by default (`PREMIUM_URL_TTL`, in seconds, is clamped to 30-300; a missing or non-numeric value gives 60). The server checks entitlement first: paid and beta accounts get links; a trial account gets links only while the trial is started, running, has time left, and has beaten within the last minute; everyone else gets `402 subscription_required` (or `403 trial_not_running`) and the subscribe screen. If the file is not in the bucket yet, or the function is not deployed, the page uses the public copy, so nothing breaks while the move is unfinished.

**What is not protected yet:** premium files are still public on `main` until the migration in `PREMIUM-MIGRATION-PLAN.md` is carried out (upload, verify, remove public copies, deploy). The recalculated exposure is **897 premium files, 401.8 MB** (`PREMIUM-EXPOSURE-AUDIT.md`; the earlier figure of 352 files undercounted). The access gateway (`PREMIUM-CONTENT-ARCHITECTURE.md`) is implemented and tested locally; live protection is not verified (`PREMIUM-LIVE-VERIFICATION.md`). Files already in public git history stay public unless history is rewritten, which needs explicit approval.

To do the move:
1. Supabase > SQL Editor: run `supabase/sql/ccu-premium-bucket.sql` (creates the private bucket).
2. Deploy `get-asset-url` (bundle in `functions-bundled/`).
3. Upload and verify with `node scripts/premium-migrate.mjs` (`--plan`, then `--upload --project-ref <ref>`, then `--verify --project-ref <ref>`). It uses the canonical storage keys the server signs, checks SHA-256, and refuses a project reference that does not match `SUPABASE_URL`. **The older `scripts/migrate-assets.mjs` and the manual GitHub workflow "Migrate premium assets to private storage" are retired** (raw-key uploads, overwrite, no project check): the script is a stub that exits with an error, the original is kept guarded in `scripts/legacy/`, and the workflow is disabled in `.github/legacy-disabled/`. The whole sequence and its approvals are in `PREMIUM-MIGRATION-PLAN.md` and `supabase/security-review/06-staging-runbook.md`; nothing is run without the owner's approval.
4. Removing the public copies is `node scripts/premium-remove-public-copies.mjs` (dry run first; it refuses unless every private copy is verified). Earlier commits still contain the files; if that matters, history has to be rewritten (`PREMIUM-HISTORY-REMEDIATION.md`).
5. A signed link controls who may obtain a file for a short time (60 seconds by default, between 30 and 300 seconds); a person with access can still save it. This is not DRM.

Other premium files (3D models, audio, simulator pages, question banks) follow the same pattern; each loader needs the same small change (`window.ccuAssets.url(path, publicUrl)`), and simulator pages need a different approach (they are whole pages: move them under the guarded app or behind the shell).

## Safe deployment order

The site on GitHub Pages updates the moment the branch is merged, so the backend must be ready first, and the page must still work if it is not. In this order:

1. **SQL**: `ccu-access-migration.sql`, then **`ccu-payment-integrity-migration.sql`**, then (if using protected files) `ccu-premium-bucket.sql`. All are additive and idempotent. Read "Payment integrity" below before running the second one. Deploy the payment Edge Functions **after** it (they call its SQL functions).
2. **Secrets**: `TRIAL_PEPPER` first (before deploying `delete-account`, which refuses to delete accounts when the pepper is set but the ledger table is missing), then the Razorpay and other secrets when you have them.
3. **Functions**: `get-entitlement`, `start-trial`, `heartbeat-trial`, `pause-trial`, `get-trial-status`, `admin-access`, the payment functions, `get-asset-url`, the store functions, and the updated `admin-beta` and `delete-account`. Turn Verify JWT off for each.
4. **Test on a spare account** against the live backend before merging (signed-in call to `get-entitlement` returns `access: trial`).
5. **Merge** the pull request (the site updates).
6. Webhooks (Razorpay, Pub/Sub, App Store) last, once keys are live.

What happens if the order is broken: if the site updates before `get-entitlement` exists, the page gets a 404 and falls back to the earlier approved-doctors-only rule (nothing opens for free). If `admin-access` is missing, the admin page falls back to `admin-beta` for the beta-doctor list and approvals and says so; trials, payments and settings need `admin-access`. If `get-asset-url` is missing, videos play from their public address. If the migration is missing but functions exist, entitlement calls fail with a server error and the page shows an access error (retry), rather than opening.

**admin-access and admin-beta** both write `beta_access` with the service role, check the same `ADMIN_EMAILS` allow-list and email confirmation, and refuse an administrator changing their own access. `admin-access` also records an audit row; `admin-beta` only logs. They can be deployed side by side. An administrator who is not in `beta_access` as approved gets the trial or subscribe screen like anyone else, and cannot approve themselves: another administrator or SQL does it once.

## Testing

```
node --test supabase/functions/_shared/*.test.mjs tests/access/static.test.mjs
python3 tests/access/browser.py          # needs: pip install playwright && playwright install chromium
python3 tests/admin-ui/browser.py        # the admin page against the REAL admin-access function, a real PostgreSQL and a fake Razorpay (cd tests/db && npm ci; cd tests/admin-ui && npm ci). See tests/admin-ui/README.md
node --test critical-care-universe/universe/*.test.mjs
node --test critical-care-universe/shell/*.test.mjs
node scripts/bundle-edge-functions.mjs --check
node --test supabase/functions/_shared/review.test.mjs
(cd tests/runtime && npm install && node run-apple-deno.mjs)   # the Apple verification modules under real Deno (see tests/runtime/README.md)
cd tests/db && npm ci && npm test        # the payment database tests (legacy backfill, mandates, reversals, store billing, migration safety): a REAL PostgreSQL, run as a normal (non-root) user. See tests/db/README.md
```

The browser suite drives the real pages with a fake Supabase and fake Razorpay. It cannot test the real Supabase, Razorpay, Google or Apple services. Do that in test mode before going live: `SANDBOX-TEST-MATRIX.md` lists every scenario and `tests/sandbox/` has read-only / test-mode probes.

## Provider calls: deadlines, errors, and how long a revocation can take

**Every outbound call has a deadline** (`_shared/providererr.mjs`, `PROVIDER_TIMEOUT_MS`): Razorpay 20 s, Google Play API 15 s, Google token request 10 s, Apple App Store Server API 15 s, certificate-status (OCSP) 10 s, e-mail 10 s. The deadline covers connecting *and* reading the answer. A call that hits it is a **timeout**: never a success, never "not found", and it never grants access. Credentials and request bodies are never copied into a result or a log (`scrubLog` also removes bearer tokens, purchase tokens inside URLs and long opaque strings from any error text that is logged).

| What the provider did | Kind | Website / app sees | Retried by |
|---|---|---|---|
| 2xx with a readable answer | ok | normal | |
| 404 / 410 | not_found | "not found" (only this status) | |
| 401 / 403 | auth_failed | operator problem (our credentials refused): 503 `store_auth_failed` (Google), 502 `provider_auth_failed` (Apple), never "not found" | an administrator fixing the key |
| 429 | rate_limited | try again (503 / 502 with `retryable`) | the sender, the app |
| 5xx, network error | unavailable | try again | the sender, the app |
| no answer in time | timeout | try again | the sender, the app |
| 2xx that is not the expected JSON | malformed | refused (502), nothing used | |
| other 4xx | rejected | refused; for a cancel, an administrator reviews it | |
| credentials not set | not_configured | 503, says so | |

Webhooks and notifications that could not be processed because a provider could not be read answer 5xx, so Razorpay, Pub/Sub and Apple deliver them again; a claimed-but-unfinished delivery is not run twice (`ccu_event_claim`).

**Ending an auto-renewal at Razorpay.** First "cancel at the end of the cycle". Only Razorpay's documented refusal *"Subscription cannot be cancelled since no billing cycle is going on."* **and** a fresh read showing the subscription was never charged (`created` / `authenticated`) allows an immediate cancel. Any other refusal (a different 400, a contradictory state, an unknown reason) is **not** worked around: the mandate stays as it is, an administrator is alerted, and the answer is `cancel_needs_review`. Timeouts, outages and rate limits are retryable; nothing is marked cancelled until Razorpay confirms.

**Apple certificate checks and the revocation delay.** Apple's signed data is verified the same way whichever implementation runs (Apple's official library or the pure-JS one): `applechain.mjs` enforces strict base64url, the chain policy (CA and `keyCertSign` for the intermediate, a non-CA leaf with the Apple marker extension, Apple Root CA G3 pinned), and certificate-status freshness. A certificate-status (OCSP) answer must be signed by the issuer, name the right certificate, and be fresh: `thisUpdate` not more than 60 s in the future, `nextUpdate` present and not passed (60 s of clock skew each way), answer body at most 64 KiB, 10 s deadline. A good answer is cached for at most 5 minutes (`OCSP_POLICY.cacheMaxMs`, frozen and tested) and never past its own `nextUpdate` or either certificate's end of validity; a revoked, unknown, malformed, expired, unreachable or timed-out answer is **never** cached as good, and an expired cache entry is asked again. **A certificate that Apple revokes can therefore still be accepted for up to the cache time plus the delay of Apple's own responder (minutes), not instantly.** Revocation of the chain does not undo a store purchase that was already verified; a refund or revocation reaches us through Apple's own notification and is applied as an order reversal.

## Live integration limits (read before calling anything production-ready)
Everything here is tested against **fakes** that follow each provider's documentation: a fake Razorpay, fake Google Play Developer API responses and fake App Store Server API responses, on a real PostgreSQL. Not tested against: real Razorpay (test or live), real Google Play or App Store sandboxes, a real Supabase project, real Pub/Sub or App Store notification delivery, or a real Android or iOS app (there is no native app in this repository). Apple's signed data **is** verified (certificate chain to the pinned Apple Root CA G3, signature, revocation, bundle id, app id, environment) with Apple's official library, but only against test certificate chains: not against Apple's real certificates, not in Supabase's hosted runtime (a local Deno 2.1.4 binary stands in for it), and the revocation (OCSP) check has only talked to local OpenSSL responders, never to Apple. Google: the amount paid comes from `orders.get`; Google's documentation confirms `orders.get`, its `total` (Money) and `lineItems[].latestSuccessfulOrderId` (the deprecated `latestOrderId` is not used), but does not document the renewal order-id suffix (`GPA...N`); the code does not depend on it (a renewal is dated by its own order's `createTime`), and an order that cannot be read is flagged for reconciliation, never priced from a guess. Razorpay: its documentation shows an unknown id as HTTP **400** `BAD_REQUEST_ERROR` "The id provided does not exist" (not 404), so both are treated as "not found" (`providerNotFound` in `payflow.mjs`), **not** as proof of cancellation, because a wrong key or a test/live mix-up looks identical; the already-cancelled (400 "not cancellable in cancelled status") and no-billing-cycle (400) replies are handled; the real responses are still unverified until `tests/sandbox/razorpay-testmode-probe.mjs` is run with test keys. Unverified assumptions: Razorpay's behaviour on month-end billing cycles and the exact fields of real store responses. **Do not treat the database test counts as proof of any of these. Run a real purchase, renewal, cancellation and refund in Razorpay test mode, a Google licence-tester track and an Apple sandbox account first.**

## Rollback
Two different things:

* **The app and the gate.** Revert the merge; to stop enforcing access, redeploy the old `index.html` gate. Trial and beta rows stay.
* **The payment-integrity migration (`ccu-payment-integrity-migration.sql`) is NOT automatically reversible.** It adds tables, but it also **rewrites existing rows** (`payment_transactions`, `user_subscriptions`). There is no down script. The rollback is **restoring the backup you took before running it**, and anything that happened after the run (new payments, cancellations, reconciliations) is lost by that restore. Read `supabase/MIGRATION-payment-integrity.md` (what changes, preview SQL, backup checklist, staging procedure, before/after comparison, mandate and reversal reports, recovery) before running it anywhere.

## Subscription policy (non-refundable monthly plan)

- One plan: CCU Monthly Subscription, Rs 580 for one month. Auto-renewal is optional, off by default, and needs its own tick box. Cancelling auto-renewal never ends paid access; access runs to the stored paid-through date.
- No voluntary refunds, partial or full. There is no refund action in `admin-access`, no refund button on the admin Payments tab, and no refund text in the app. Refunds, reversals, charge corrections, chargebacks and disputes that the law, Razorpay, card networks, Google Play or Apple require are handled in the provider's own dashboard or the store. The webhook and store notifications record them (`refunded_paise`, `refunded` and `partially_refunded` statuses, audit rows), so reconciliation still works.
- A failed website renewal never extends access and does not start a grace period. Google Play and the App Store keep their own store-run grace periods.
- Manual renewal: a user can buy another month at any time. The new month is added after the current paid-through date. A capture in the last 2 minutes is refused (`recent_payment`) and an unpaid order from the last 15 minutes is reused, so a double tap cannot create two purchases. A second payment id can never be applied twice.
- One month is one calendar month (UTC): 31 Jan + 1 month = 28/29 Feb. There is no 30-day rule on the website any more. See "Payment integrity".

## Payment integrity (ccu-payment-integrity-migration.sql)

**What changed and why.** A payment used to be recorded, then applied to the subscription in separate steps, so a failure in the middle left a customer who had paid with no access. The subscription row was also read, changed in JavaScript and written back, so two payments at once could overwrite each other. Now every change is one SQL function (one database transaction): `ccu_settle_payment` records the payment, adds its month to a **ledger** (`payment_periods`), rebuilds the subscription row from the ledger and writes the audit row, all or nothing. Running it twice, or from the webhook and the browser at the same time, applies the payment once. `payment-webhook` answers 500 when something fails part-way, and a delivery that failed is processed again when Razorpay retries it.

**The ledger.** Website access is the replay of the account's valid payments in the order they were captured. Each payment pays for one month starting where the previous one ends (or when it was captured, if access had lapsed). A reversal (refund or lost dispute) removes only that payment's month, and later months move earlier with no gap, so a refund of an old payment never ends a newer paid month. Reversals are de-duplicated by Razorpay's own refund / dispute id, not by webhook id. Only a refund with status `processed` and a dispute with status `lost` count. A **partial** refund is recorded and the administrators are emailed; it does not shorten access (see the decision list in the pull request: this is a policy choice and has not been changed without approval).

**Disputes** (`payment.dispute.*`) are stored with their event history, linked to the payment and account, and the administrators are emailed on creation, on `action_required` and on loss. Opening a dispute does not take access away. A lost dispute reverses only its payment. A lost dispute is final: a later conflicting event is flagged for a human.

**Month and billing dates.** One month = one calendar month. For auto-renewal the period uses Razorpay's own cycle dates (`current_start`, `current_end` on `subscription.charged`) when they are plausible (a whole number of seconds, 28 to 31 days); otherwise the calendar month is used and the event is audited. A failed renewal grants nothing. There is no grace period on the website. Google Play and the App Store keep their own timing and are not touched.

**Price lock.** The price lives in `ccu_plan_versions`. `ccu_config.plan_price_paise` can only be set to the price of the active plan version (a trigger enforces it), and `admin-access` refuses to change it. A subscriber's renewal is checked against the price of the plan version their mandate was created under, so a later price change never makes an existing subscriber's renewal fail. To change the price: create a new Razorpay plan, set `RAZORPAY_PLAN_ID`, and in SQL insert a new `ccu_plan_versions` row (deactivating the old one) in one transaction.

**Auto-renewal.** Each Razorpay subscription is a row in `payment_mandates` with its history. The database allows one open mandate per account. The consent the person ticked (wording version, terms version, a SHA-256 fingerprint of the exact wording, time, plan) is stored immutably in `auto_renew_consents`; `auto_renew_consent_status` joins it to the mandate's state and its cancellation. A mandate is marked cancelled only after Razorpay confirms; if Razorpay cannot be reached it stays active and the person can try again. Cancelling asks Razorpay to cancel at the end of the billing cycle (immediately if no cycle has started), and paid access continues to the end of the paid month. An extra mandate (an abandoned checkout the person later completes, or a race) is ended at Razorpay so nobody is billed twice; the admin action `mandate_cleanup` retries any that could not be ended.

**Migrated auto-renewals** (Admin > Auto-renewals). Every mandate carried over from older records is `unverified` and listed with the account, the Razorpay reference, our status and Razorpay's status. **Verify** reads Razorpay (nothing is written there) and records what it says: active, cancelled/completed, or *not found*. **Cancel** asks Razorpay to stop it at the end of the paid month and is recorded only when Razorpay confirms; a failure leaves it open and listed. **Mark not found** is offered only after Razorpay itself said it does not know the reference, asks for a confirmation, and closes it in writing; "not found" is never turned into "cancelled" automatically. Every action needs a reason of at least 10 characters and stores your email, the time and a whitelisted part of Razorpay's answer (no customer details); the same page lists the recent administrator actions. The same page lists store purchases whose price could not be verified and Google voids still waiting for their purchase (an alert goes to the administrators after 24 hours; there is no scheduler, so the check runs when a Google notification arrives and when this page is opened).

**Admin actions** (Admin > Fix a payment; all need a reason of at least 10 characters, except reading the migration report, and are written to `access_audit_log` with your email, the payment and the account): inspect a payment; apply a captured payment that has no access (the provider must show it captured, for the right amount and a known order); recalculate an account from its ledger; **record the provider's refunds on a payment** (it reads Razorpay's own refund list and records each refund under its real `rfnd_` id, so the same refund arriving later by webhook is counted once; nothing is invented and it creates no refund at the provider); re-read a dispute; end extra mandates; **reconcile migrated auto-renewals** (reads Razorpay, changes nothing there); **stop preserving an account's pre-migration paid-through date** (an administrator's written decision; it never creates a refund record); show the migration report. There is no arbitrary grant and no refund button.

**Running the migration on production safely.**
1. Its first statement is a safety check (item 2), so a problem is found before anything changes. Sent as one multi-statement query, PostgreSQL also runs it as a single transaction (this is how the tests run it); every statement is idempotent, so if it is ever stopped part-way you can fix the cause and run it again.
2. It stops with a clear message if any account has two `web` rows in `user_subscriptions`; keep the row with the latest `expiry_date` for each, delete the others, and run it again.
3. It deletes no row and drops no table, column or data. Its only DROP statements are `drop trigger/policy if exists` on 12 objects it creates itself (re-created straight away), the one earlier `ccu_store_commit` function signature, and the `user_subscriptions.mandate_status` check constraint (dropped and re-created to allow `cancel_requested`); the exact list is in the file header. It does **update** existing payment and subscription rows (see the list in `MIGRATION-payment-integrity.md`). It adds columns and tables, a unique index on `user_subscriptions(user_id, platform)` and on one open order / one open mandate per account.
4. **Backfill.** Existing captured Razorpay payments are copied into the ledger and every affected account is rebuilt from it. This also repairs customers whose payment was captured but never applied by the old code. The old schema did not store a capture time, so each historical payment gets one from evidence copied **before any update** (audit log, the renewal row's creation time, or the order time capped at one day after it), labelled with where it came from and whether it is an estimate (`captured_at_basis`, `captured_at_estimated`). A live `updated_at` is never used. **An account keeps the paid-through date it already has** (operator adjustments and a running legacy grace period included); the ledger only extends beyond it. **Legacy auto-renewals are reconstructed** as `payment_mandates` rows (status `unverified` and marked for reconciliation unless the old row recorded a cancellation), so the person can cancel and an administrator can reconcile with Razorpay. The read-only report `ccu_migration_report` lists every account whose entitlement is extended, shortened, unchanged, estimated, needs mandate reconciliation, keeps a legacy grace period, or needs a review. Full detail, the preview SQL and the staging procedure are in `supabase/MIGRATION-payment-integrity.md`.
5. **Back up first, and run it on a staging copy first.** Take a Supabase backup / point-in-time recovery point (that backup is the rollback) and run the logical copy in the checklist. Review the report; every `shortened` row needs a documented reason.
6. Deploy the payment Edge Functions after the migration. If a function is deployed first it fails (the SQL functions do not exist yet), and Razorpay retries, so nothing is lost.

**Limits of what has been tested.** The SQL, the payment orchestration and the scenarios above are tested in `tests/db` against a real PostgreSQL 17 with a **fake Razorpay** that follows Razorpay's documentation. Nothing here has run against Razorpay (test or live), Google Play, the App Store or Supabase itself. Before going live, in Razorpay **test mode**: make a one-time payment, a subscription first charge and a second charge, a refund, cancel at cycle end, and confirm each webhook arrives with the fields the code reads (the code tolerates a missing optional field but never invents one). Razorpay test mode cannot reproduce a real chargeback; dispute handling is based on the documented payload.

