# Native billing readiness (Google Play Billing and Apple StoreKit)

**Status: native billing is NOT complete.** The server verifies store purchases and the web page has the screens and hand-off for them. No native app project and no billing plugin exist in this repository, so nobody can buy anything inside a store app yet. Nothing in the code simulates a successful purchase.

## What the repository contains (audited)

- No Capacitor project: no `capacitor.config.*`, no `package.json`, no `android/` or `ios/` folder, no Xcode or Gradle files. The only trace of Capacitor is `window.Capacitor` being read by `auth/access.js` to detect a native wrapper (`native()` and `platform()`).
- The web app is a static site with a PWA manifest. If a native wrapper exists, it lives outside this repository.
- Server side (done, tested with fixtures, never run against the real stores): `verify-google-purchase`, `verify-apple-transaction`, `google-play-notifications`, `apple-notifications`.
- Web side (done, tested with a test double that is not shipped): the store-app subscribe screen, the hand-off contract below, restore, cancel and pending handling.

## Status by capability

| Capability | Server | Web page | Native side | Needs |
|---|---|---|---|---|
| Purchase initiation, Android | n/a | calls `CCU_NATIVE_BILLING.purchase` | **Not built**: Play Billing Library plugin | native build environment, Play Console product |
| Purchase initiation, iOS | n/a | same | **Not built**: StoreKit 2 plugin | Mac/Xcode or macOS cloud builder, App Store Connect product |
| Restore, Android | `verify-google-purchase` accepts any token | calls `restore` | **Not built**: `queryPurchasesAsync(SUBS)` then send each token | as above |
| Restore, iOS | `verify-apple-transaction` accepts a transaction id | calls `restore` | **Not built**: `AppStore.sync()` and `Transaction.currentEntitlements` | as above |
| Server verification, Google | Implemented: Play Developer API `subscriptionsv2`, product, account binding, acknowledge | n/a | n/a | service account JSON, package name (credentials) |
| Server verification, Apple | Implemented: App Store Server API, product, `appAccountToken` binding | n/a | n/a | Issuer id, key id, `.p8` key, bundle id (credentials) |
| Renewal notifications, Google | Implemented: Pub/Sub push, Google-signed token checked, state re-read from the API | n/a | n/a | Pub/Sub topic and push subscription (configuration) |
| Renewal notifications, Apple | Implemented: V2 notifications, state re-read from Apple | n/a | n/a | URL set in App Store Connect (configuration) |
| Cancellation and expiry | Implemented: a cancelled subscription keeps access until its paid expiry; expiry, hold, grace, revoke, store-required refund map to events (the app itself offers no refund control; store refunds follow the store's policy) | account panel shows status | n/a | none |
| Pending purchases (Google pending, Apple Ask to Buy) | Implemented: pending grants nothing | shows a pending message | plugin must report `status:"pending"` | plugin |
| Account binding | Implemented: rejects a purchase bound to another user | passes `accountId` | **plugin must apply it** (below) | plugin |

## The contract the web page expects from a native plugin

The wrapper defines `window.CCU_NATIVE_BILLING` before the page asks for it:

```js
window.CCU_NATIVE_BILLING = {
  // arg = { productId: "ccu_monthly", accountId: "<Supabase user id, a UUID>" }
  purchase: async (arg) => result,
  restore:  async (arg) => result,      // optional
};
// result is one of:
//   { status: "purchased", purchaseToken }        Android (Play purchase token)
//   { status: "purchased", transactionId }        iOS (StoreKit transaction id, as a string of digits)
//   { status: "restored",  purchaseToken | transactionId }
//   { status: "pending" }                         Google pending purchase, Apple Ask to Buy
//   { status: "cancelled" }                       the user backed out
// Throw for any other failure. Never report "purchased" unless the store did.
```

What the plugin must do so the server accepts the purchase:

- **Android.** Product id `ccu_monthly` (lowercase: Google allows no capitals). Call `BillingFlowParams.Builder().setObfuscatedAccountId(accountId)`. Return the `purchaseToken` of the purchase. Do not acknowledge in the app; the server acknowledges after it has verified (it must happen within 3 days or Google refunds). Restore: `queryPurchasesAsync(SUBS)` and return the token of the active subscription.
- **iOS.** Product id `ccu_monthly`. StoreKit 2: `product.purchase(options: [.appAccountToken(UUID(uuidString: accountId)!)])`, then `transaction.finish()` only after the web page reports success (or after the server confirmed). Return `String(transaction.id)`. Restore: `try await AppStore.sync()` then iterate `Transaction.currentEntitlements` and return the `id` of the current subscription. Also listen to `Transaction.updates` and pass new transactions the same way.

The page then calls `verify-google-purchase` or `verify-apple-transaction` and unlocks only when `get-entitlement` answers `paid`. A purchase the server cannot verify, or one bound to a different account, grants nothing.

## What cannot be done from this repository

1. **A native build environment.** Compiling Kotlin and Swift needs Android Studio and Xcode (a Mac). The owner works from an iPhone only. Options: a hosted build service with macOS runners (for example GitHub Actions macOS runners, Codemagic, or Ionic Appflow) driven from a repository that holds the native projects, or a developer with a Mac.
2. **Developer accounts and signing.** Apple Developer Program membership (annual fee), a Google Play Console developer account (one-time fee), signing certificates and keys.
3. **Store products.** `ccu_monthly` as a monthly auto-renewing subscription in both stores.
   - Price: Apple sells subscriptions only at its published price points, so Rs 580 may not exist exactly; pick the nearest price point and decide whether the web price should match. Google lets you set Rs 580.
4. **Store review.** Apple requires a visible Restore Purchases control (present on the screen), subscription terms and a working privacy policy and support page; Google requires the Play Billing flow for digital content sold in the app. The website's Razorpay checkout is deliberately not offered inside the store apps.
5. **Real testing.** Sandbox testers and Play licence testers, with real store accounts, on real devices. None of that can be done here.

## Safe order of work

1. Create the native projects in a separate repository (or a clearly separated folder) and decide who builds them.
2. Create the two store products and the service credentials; set the secrets listed in `README-access.md` (`GOOGLE_PACKAGE_NAME`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `APPLE_*`; optional `GOOGLE_PRODUCT_ID`, `APPLE_PRODUCT_ID`).
3. Write and compile the billing plugin to the contract above; test with sandbox accounts.
4. Point the Pub/Sub push subscription and the App Store notification URL at the two notification functions.
5. Test: buy, restore on a second device, cancel (access remains until expiry), let it expire, a store-issued refund (done in the store's test tools, not in the app), and a purchase made while signed in as another account.

## What was fixed while auditing

The server used to expect the store product id `CCU_MONTHLY` in capitals, which Google Play does not allow, so no Google purchase could ever have matched. The id is now `ccu_monthly` by default, compared without regard to case, and overridable with `GOOGLE_PRODUCT_ID` and `APPLE_PRODUCT_ID`. The website plan id inside the database stays `CCU_MONTHLY`.
