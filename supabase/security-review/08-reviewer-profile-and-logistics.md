# 8. Recommended reviewer profile, access and reproduction

## Skills

| Area | Skill needed | Why |
|---|---|---|
| Web security | Service workers (scope, update, caching, interception limits), same-origin policy, browser caches, GitHub Pages behaviour | Q1, Q2, Q6, Q12 |
| Cloud/API security | Supabase Auth, Edge Functions (Deno), Storage and RLS policies, signed URLs, CDN caching | Q3-Q6 |
| Authorization testing | Path/encoding/Unicode fuzzing, rate-limit and scraping analysis | Q4, Q5, Q9 |
| Payments | Razorpay (orders, subscriptions, webhooks, refunds, disputes), Google Play Billing, StoreKit 2 and App Store Server API, idempotency and ledger design, Indian recurring-payment (RBI mandate) rules | File 07 |
| Data/SQL | PostgreSQL functions, transactions, concurrency, migrations on live data | File 07 |
| Mobile | Real-device testing on iPhone Safari and Android Chrome | Device plan |
| Git/repo hygiene | History rewrite tooling, exposure of public repositories, forks | History plan |

One person rarely has all of these: expect a web/cloud security reviewer and a separate payments reviewer.

## Access the reviewer needs

Read access to this repository and PR #59, #60; **no production access**; a staging Supabase project and test accounts only after the owner creates them; no service-role key outside the staging run; no real customer data.

## Reproducing the local results (all offline)

Requirements: Node 20+, Deno (2.1.4 and 2.9.6; an Apple build is also used), PostgreSQL, Python 3 with Playwright and Chromium.
```
node scripts/premium-inventory.mjs --check      # inventory up to date
node scripts/premium-manifest.mjs --check       # manifest (mode transition)
node scripts/premium-keys.mjs --check           # canonical keys, no collisions
node scripts/bundle-edge-functions.mjs --check  # 18 bundles up to date
node --test tests/access/*.test.mjs supabase/functions/_shared/*.test.mjs
node tests/security/mutation-runner.mjs         # 20 mutants (M1-M15 with variants), requires a clean tree; reverts each
python3 tests/access/gateway-browser.py ; python3 tests/access/gateway-boundary-browser.py
```
The database, bundle-execution and Apple-Deno suites need the PostgreSQL and Deno set-up that the test files in `tests/db/` and `tests/runtime/` expect (see `tests/db/README.md` and `tests/runtime/README.md`; the harness I used here also needs a non-root database user and Deno installs that are not scripted); the mutation runner refuses to start on a dirty tree and verifies a clean tree afterwards.

## What the reviewer should not do

The legacy uploader (now `scripts/legacy/migrate-assets.legacy.mjs`, guarded; the old path is a stub) and the old manual workflow (now disabled under `.github/legacy-disabled/`) must not be run against any project. Do not use a production key anywhere. Do not run the removal or history tools in the production working copy.
