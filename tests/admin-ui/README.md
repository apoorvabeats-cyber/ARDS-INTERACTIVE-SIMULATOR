# Admin page browser tests

`python3 tests/admin-ui/browser.py [name-filter]` drives the real admin page (`critical-care-universe/admin/index.html`) in Chromium against:

* the **real** `supabase/functions/admin-access/index.ts` (bundled with esbuild; only `@supabase/supabase-js` is replaced by `fake-supabase.mjs`, a small query layer over PostgreSQL),
* a **real** PostgreSQL 17 carrying the **real** migrations (`tests/db/harness.mjs`), seeded with legacy accounts, and
* a **fake** Razorpay (`tests/db/support.mjs`) that records every call. No request ever leaves the machine: Razorpay, Google, Apple and Supabase are never contacted.

Setup once: `cd tests/db && npm ci`, `cd tests/admin-ui && npm ci`, `pip install playwright && playwright install chromium`.
PostgreSQL will not run as root: as root the runner starts the host as the user named in `CCU_HOST_USER` (default `pguser`; `chmod -R a+rX` the repository for it).

What it covers: sign-in and authorization (signed out, non-administrator, unverified email, and the server refusing every action even when the page is bypassed);
the mandate list; verify / cancel / mark-not-found with the mandatory reason, confirmation dialogs, success and failure messages and the audit trail; duplicate clicks;
network failure; no action on navigating away or reloading; HTML in account data shown as text; payment recovery and refund recording on the existing payment screen.

What it does **not** prove: how real Razorpay answers (the fake follows the documentation), real Supabase authentication (the fake accepts test tokens), or any native app.
