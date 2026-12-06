# Sandbox probes (run by hand, with your own sandbox credentials)

These scripts call the **real** Apple, Google Play and Razorpay APIs in their sandbox / test / read-only modes and compare the answers with what the code in `supabase/functions/_shared` assumes. They are not run by CI and not deployed.

```
cd tests/sandbox && npm install
node apple-live-readonly.mjs                                   # no credentials; needs internet
RAZORPAY_KEY_ID=rzp_test_... RAZORPAY_KEY_SECRET=... node razorpay-testmode-probe.mjs [--create]    # add RAZORPAY_PLAN_ID=plan_... for --create
GOOGLE_SERVICE_ACCOUNT_JSON='{...}' GOOGLE_PACKAGE_NAME=com.example.app GOOGLE_PROBE_PURCHASE_TOKEN=... [GOOGLE_PROBE_RENEWAL_ORDER_ID=GPA...N] node google-play-readonly-probe.mjs
```

Safeguards built in: the Razorpay probe refuses any key that is not `rzp_test_`; `--create` makes one test-mode subscription and cancels it (no payment is possible without a checkout); the Google probe only reads; the Apple probe only downloads public certificates and asks Apple's OCSP responder one question. Credentials are read from the environment only and are never printed or written; outputs go to `out/` (git-ignored) with purchase tokens shortened. A script that cannot do its job prints `SKIPPED` / `REFUSED` and exits non-zero (2 / 3), never PASS.

The full scenario plan is `supabase/SANDBOX-TEST-MATRIX.md`.

**Staging.** Before any external test run `node staging-gates.mjs` (see `supabase/STAGING-GUIDE.md`): it refuses to clear anything unless the project reference, store mode, test keys, webhook URLs, mail setting and test-only data all agree that this is staging. It prints no secret. The 62 scenarios are in `supabase/STAGING-TEST-MATRIX.md`; none has been run.
