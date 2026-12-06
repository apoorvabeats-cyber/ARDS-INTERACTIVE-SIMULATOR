# Critical Care Universe: access, trial, beta and subscription

Everything here is written so it can be done from an iPhone in Safari (Supabase dashboard, Razorpay dashboard, GitHub). Nothing in this branch changes the live site until you merge it and complete the steps below. Do the steps in order.

## What the system does

One server-side decision, in this order, for every signed-in account:

1. **Paid**: a verified, unexpired subscription (website payment, Google Play, or App Store).
2. **Beta**: the beta programme is active and the account is allowed (open to everyone, or only selected doctors).
3. **Free trial**: 900 seconds (15 minutes) of use, once per account, counted on the server.
4. **None**: the subscription screen.

The browser never decides. It asks `get-entitlement`, shows the answer, and keeps the trial clock moving with heartbeats.

**Trial.** It starts on the first tap of any Home button. It does not start on launch, logo, login, legal acknowledgement, or Home merely appearing. It pauses when the app goes to the background, you sign out, or the page closes, and it resumes on the next login. It survives refresh, cleared storage and a new device because the clock is stored per account in the database. Deleting an account and registering again with the same email does not give a new trial (the email is kept only as a keyed hash).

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
Supabase > Edge Functions > Secrets. Already set for the beta system: `ADMIN_EMAILS`, `ALLOWED_ORIGINS`. Add:

| Secret | Value | Needed for |
|---|---|---|
| `TRIAL_PEPPER` | a long random string (40+ characters). Never change it afterwards. | trial email ledger (required) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | from Razorpay (test keys first) | website payments |
| `RAZORPAY_WEBHOOK_SECRET` | the secret you choose in Razorpay > Webhooks | webhook verification |
| `RAZORPAY_PLAN_ID` | the plan id from Razorpay (only for auto-renew) | auto-renew |
| `RECEIPT_SELLER_NAME`, `RECEIPT_SELLER_ADDRESS`, `RECEIPT_SELLER_GSTIN` | your legal details | receipts |
| `BREVO_API_KEY`, `MAIL_FROM` | Brevo key and a verified sender | payment emails (optional; without them nothing is emailed) |
| `GOOGLE_PACKAGE_NAME`, `GOOGLE_SERVICE_ACCOUNT_JSON` | Play Console | Google Play |
| `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT` | Pub/Sub push settings | Play notifications |
| `APPLE_BUNDLE_ID`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | App Store Connect | Apple |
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
| get-asset-url | the app (not wired yet) | signed-in user with access |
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
2. **Website details.** Razorpay's review needs a live site with pricing, terms, privacy policy, refund policy and contact details. The site already has privacy, support and the new subscription terms (`legal/subscription.html`). Have a lawyer check the refund wording before submitting.
3. **Test mode first.** Dashboard toggle to Test mode > Account & Settings > API keys > generate. Put the test key id and secret in the secrets above. Test with Razorpay's published test card and UPI ids; nothing is charged.
4. **Webhook.** Settings > Webhooks > Add: URL `https://<project-ref>.supabase.co/functions/v1/payment-webhook`, a secret of your choosing (also set as `RAZORPAY_WEBHOOK_SECRET`), events: `payment.captured`, `payment.failed`, `refund.created`, `refund.processed`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed`.
5. **Auto-renew plan.** Subscriptions > Plans > Create: monthly, amount Rs 580. Copy the plan id into `RAZORPAY_PLAN_ID`. Auto-renew needs Razorpay Subscriptions enabled for your account; for card recurring payments, RBI rules require the customer to authorise each mandate, which Razorpay Checkout handles.
6. **Go live.** After KYC: switch to live keys, replace the three Razorpay secrets, create the live webhook and live plan (test objects do not carry over), and make one real Rs 580 payment yourself, then refund it from the admin Payments tab.

How payment is protected: the amount is set on the server; the checkout signature is verified with HMAC-SHA256; the payment is fetched from Razorpay again and its amount, currency and status are checked; each webhook delivery and each payment is recorded once, so repeats change nothing; access is granted only after verification, never on the browser's word. Refunds are issued to the original payment through Razorpay from the admin page.

## Part 3: Google Play (Android)

You need a Google Play developer account (one-time fee) and an Android build of the app (the project uses Capacitor; the Android wrapper is a separate piece of work).

1. Play Console > your app > Monetise > Products > Subscriptions > Create: product id `ccu_monthly`, base plan monthly auto-renewing, price Rs 580.
2. Create a Google Cloud service account with Play Developer API access; Play Console > Setup > API access > grant it "View financial data" and "Manage orders and subscriptions". Put its JSON in `GOOGLE_SERVICE_ACCOUNT_JSON` and your package name in `GOOGLE_PACKAGE_NAME`.
3. Real-time notifications: create a Pub/Sub topic, give `google-play-developer-notifications@system.gserviceaccount.com` publish rights, create a **push** subscription to the `google-play-notifications` function URL with a service account and audience; set `GOOGLE_PUBSUB_AUDIENCE` and `GOOGLE_PUBSUB_SERVICE_ACCOUNT` to match. In Play Console > Monetisation setup, set the topic name.
4. Test with licence testers and an internal test track before release.

### The native purchase bridge (not built)
The server side is done and tested. The Android and iOS wrappers still need a billing plugin. The web code expects the wrapper to define:

```js
window.CCU_NATIVE_BILLING = {
  purchase: async () => ({ purchaseToken }),      // Android: Google Play purchase token
  // iOS: ({ transactionId })
  restore:  async () => ({ purchaseToken }),      // optional; same shape as purchase
};
```
Pass the user's Supabase user id as the obfuscated account id (Android) or `appAccountToken` (iOS) when launching the purchase; the server rejects a purchase that belongs to a different account. Until the plugin exists the app shows "In-app purchase is being set up".

Note: store rules for apps that unlock digital content generally require the store's billing in the store-distributed apps. Keep website payment (Razorpay) for the website only.

## Part 4: App Store (iOS)

1. App Store Connect > your app > Subscriptions > create a group and an auto-renewable subscription `ccu_monthly`, Rs 580 (pick the closest price tier), 1 month.
2. Users and Access > Integrations > In-App Purchase: generate a key. Note the Issuer ID and Key ID; download the `.p8` once. Set `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (the file's text), `APPLE_BUNDLE_ID`.
3. App Information > App Store Server Notifications: set the production and sandbox URL to the `apple-notifications` function, version 2.
4. Test with Sandbox testers. The server tries production first and falls back to sandbox.

## Part 5: Protected content (optional, recommended)

GitHub Pages cannot protect files. See `supabase/ACCESS-CONTENT-AUDIT.md` for the current list. To protect premium files: Supabase > Storage > new **private** bucket `ccu-premium`, upload the assets, deploy `get-asset-url`, change pages to ask it for a 5-minute link, then remove the originals from the repository.

## Testing

```
node --test supabase/functions/_shared/access.test.mjs tests/access/static.test.mjs
python3 tests/access/browser.py          # needs: pip install playwright && playwright install chromium
node --test critical-care-universe/universe/*.test.mjs
node --test critical-care-universe/shell/*.test.mjs
node scripts/bundle-edge-functions.mjs --check
```

The browser suite drives the real pages with a fake Supabase and fake Razorpay. It cannot test the real Supabase, Razorpay, Google or Apple services. Do that in test mode before going live.

## Rollback
The migration only adds tables and one column. To roll back the app, revert the merge; to stop enforcing access, redeploy the old `index.html` gate. Payment and trial rows can stay.
