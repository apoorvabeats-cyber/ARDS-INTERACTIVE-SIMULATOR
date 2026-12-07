# Reviewer brief A: web and cloud security (premium content protection)

You are asked for an **independent** review of work done by the implementation team (the team's own audit is labelled a self-audit and is not independent). Your findings should say what you tested, on what, and what you could not test.

## Scope
Gateway and service worker; private Supabase bucket; authorization and signed URLs (`get-asset-url`); CDN and browser caching; rate limiting; public Git history; real-device verification. **Out of scope** for this brief: payments (brief B).

## Exact commits
- Repository: `apoorvabeats-cyber/ards-interactive-simulator` (public). Branch `feature/ccu-premium-content-protection`.
- **Code under review: `63f285d`.**
- Security review package added at `d11ec19` (documents only).
- Follow-up commit(s) after `d11ec19` add documents, the retirement of the legacy upload tools and their test. The reference tip is `e2bc9b0e5245780283882d3afda7c9f7141fd277`; the final tip (documentation-only commit after it) is in the handoff message and `START-HERE.md`. Confirm the code is unchanged:
  `git diff --stat 63f285d..<tip> -- supabase/functions supabase/functions-bundled supabase/sql critical-care-universe ccu-gateway-sw.js 404.html index.html` must print nothing.
- Base for the premium work: `4b3f486`. The branch is stacked on PR #60 (`e264a99`), which is stacked on PR #59 (`e7c29d9`). Neither is merged.

## Read first (in this order)
`supabase/security-review/README.md`, `01-architecture.md`, `02-server-storage-ratelimit-cache.md`, `03-revocation-keys-tests.md`, `04-known-issues-and-exposure.md`, `05-reviewer-questions.md` (the 12 questions are yours), `06-staging-runbook.md`. Then `supabase/PREMIUM-TRUST-BOUNDARY.md`, `PREMIUM-REVOCATION-WINDOW.md`, `PREMIUM-HISTORY-REMEDIATION.md`, `PREMIUM-DEVICE-TEST-PLAN.md`, `PREMIUM-MUTATION-RESULTS.md`.

## Files to read in the code
`supabase/functions/get-asset-url/index.ts`; `_shared/assets.mjs`, `ratelimit.mjs`, `premium-paths.mjs`, `server.ts`; `ccu-gateway-sw.js`; `critical-care-universe/auth/gateway-core.js`, `gateway.js`, `gate.js`, `premium-manifest.json`; `404.html`; `supabase/sql/ccu-premium-bucket.sql`, `ccu-premium-bucket-verify.sql`; `scripts/premium-inventory.mjs`, `premium-manifest.mjs`, `premium-keys.mjs`, `premium-migrate.mjs`, `premium-remove-public-copies.mjs`; `supabase/premium/policy.json`.

## What exists, and what does not
- Exists: LOCAL tests (real Deno, PostgreSQL, Chromium + a real service worker); SIMULATED browser tests against a fake server and storage; 20 mutation tests, all caught.
- **Does not exist:** any staging project, any real signed-URL test, any real-device test, any measurement of revocation or caching, any run of the bucket-verify SQL. **Nothing is STAGING-VERIFIED.**
- **The 897 premium files (401.8 MiB, about 421 MB) are public today** and in Git history. Transition mode (the current default) does not protect them.

**Production testing is not authorised.** No production access of any kind (see `START-HERE.md` section 5).

## Reproduce locally (offline; no production access)
```
git clone https://github.com/apoorvabeats-cyber/ards-interactive-simulator.git && cd ards-interactive-simulator
git checkout feature/ccu-premium-content-protection        # confirm 63f285d is an ancestor of the tip
node scripts/premium-inventory.mjs --check
node scripts/premium-manifest.mjs --check
node scripts/premium-keys.mjs --check
node scripts/bundle-edge-functions.mjs --check
node --test tests/access/*.test.mjs supabase/functions/_shared/*.test.mjs
python3 tests/access/gateway-browser.py ; python3 tests/access/gateway-boundary-browser.py    # needs Python 3, Playwright, Chromium
node tests/security/mutation-runner.mjs                     # requires a clean tree; reverts every change; ~15 min
```
Server tests under real Deno and PostgreSQL: `tests/runtime/bundle-exec.test.mjs` (needs Deno 2.1.4 and 2.9.6, see `tests/runtime/README.md`) and `tests/db/` (needs a non-root user, see `tests/db/README.md`). Results at `63f285d` (historical; the current matrix, run on `e2bc9b0`, is `START-HERE.md` section 4): node 400/400, DB 201/201, bundle execution 98/98, Apple Deno 23/23, browsers 17, 15, 26, 43 (all pass).

## What to do (priority order)
1. Attack the claim "a bypassed worker obtains nothing in strict mode" (Q1, Q2, Q12). Strict mode exists only in tests until a staging build is made.
2. Review `get-asset-url` for authorization-before-signing, path handling, error leakage, batch behaviour (Q4, Q9, Q10, Q11).
3. When staging exists: run the bucket-verify SQL; test the signed URL for replay, expiry, cross-object use, caching headers (Q3, Q4, Q6); measure revocation (Q7); load-test the rate limiter through the real gateway (Q5).
4. Check canonical keys against real storage behaviour (Q8).
5. Run `PREMIUM-DEVICE-TEST-PLAN.md` on iPhone Safari, Android Chrome, desktop Chrome and Safari, Firefox.
6. Review the Git-history remediation options and say which you would recommend; the team has **not** rewritten history.

## Hard limits
Production: no access, no probing beyond reading public pages. Do not run anything against `criticalcareuniverse.in` that creates load. Do not use the retired uploader (`scripts/migrate-assets.mjs` is now a stub; the original is guarded in `scripts/legacy/`). Staging only, with test accounts, after the owner creates it. No real customer data.

## Deliverable
A written report: findings with severity, reproduction, evidence, and the evidence label you can honestly give (STAGING-VERIFIED only for what you observed on staging); a list of what you did not test; answers to Q1-Q12; and your verdict on whether strict mode with public copies removed is safe to plan for production.
