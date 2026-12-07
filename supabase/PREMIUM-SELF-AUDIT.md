# Premium content protection: implementation-team self-audit

**This is an implementation-team self-audit. It is not independent.** It was written by the team that built the feature, so it can share that team's blind spots. It should be followed by a review from someone who did not write the code (see "Requires independent human review").

**A local pass does not mean the 897 public files are protected. They remain exposed until a separately approved migration is completed and verified.** Nothing was uploaded, deleted, merged, deployed or rewritten in Git history; production and Supabase were not touched; PR #59 and PR #60 were not modified; all original source files are preserved.

- Branch: `feature/ccu-premium-content-protection`. Base of the audit: `4b3f486` (last pushed commit before this audit). The exact audited commit and the changed-file list are in the final report and reproducible with `git diff --stat 4b3f486..HEAD`.
- Date: 2026-12-06.

## Evidence classes used in this document

| Label | Meaning |
|---|---|
| **Locally verified** | Ran here and passed, against real components: real Deno (2.1.4, 2.9.6 and the Apple build), real PostgreSQL, real Chromium with a real service worker |
| **Simulated** | Ran here, but against a fake: fake storage (including a fake case-insensitive store), fake `get-asset-url` in the browser tests, a script override standing in for a deploy |
| **Documented but not tested** | Described in a plan or analysis; no test exists or could run here |
| **Requires staging** | Needs the real Supabase project (signed URL expiry, storage/CDN caching, bucket policies, listing) |
| **Requires independent human review** | Everything in this document, plus judgments on architecture and residual risk |

Static source reading is not counted as proof of runtime behaviour anywhere below.

## Results summary

| Area | Result | Evidence |
|---|---|---|
| Mutation testing, 18 deliberate defects (the 7 approved plus 11 extra variants) | **18 caught, 0 survived**; each defect made at least one test that passes on real code fail; every mutation reverted and tree verified clean | Locally verified; `PREMIUM-MUTATION-RESULTS.md` |
| Server-side review of `get-asset-url` (traversal, encoded separators, Unicode, case, error leakage, authorization before signing) | One gap fixed (allowlist); rest holds | Locally verified (real Deno + PostgreSQL) |
| Rate limiting | Implemented per account, per instance | Locally verified; real-platform behaviour requires staging |
| Service-worker trust boundary | Documented; transition mode is NOT protection | Simulated; `PREMIUM-TRUST-BOUNDARY.md` |
| Revocation window | Analysed; **not proven**; about one minute by design (up to 5 minutes if configured) | Documented but not tested |
| Case-colliding names (V2/v2, V3/v3) | Fixed with canonical keys and complete mapping; originals untouched | Locally verified + Simulated (fake case-insensitive store) |
| Git history | Remediation plan only; not run | Documented but not tested |
| Real devices | Plan only; not run | Documented but not tested; requires staging |
| Full regression after remediation | See "Tests executed" | Locally verified |

## Findings

Severity is the implementation team's own view.

### Critical / High

**H1. The 897 premium files (401.8 MB) are still public on `main` and in public Git history. (Open; by design until migration.)**
Reproduce: `curl -I https://criticalcareuniverse.in/<any path in supabase/premium/inventory.csv class "premium">` returns 200 with no sign-in. Fix: the separately approved migration (upload to private bucket, verify, strict mode, remove public copies). Evidence: inventory + exposure history, Locally verified as a list; the live fact requires staging/production observation.

**H2. Transition mode gives no protection (b02, b03, b06, b15). (Open; documented.)**
In transition mode a missing storage object falls back to the public copy, and a browser with no worker, a first load, disabled workers or a direct request gets the public copy. Do not describe transition mode as protected. Fix: strict only, after removal of public copies.

**H3. Git history exposure is permanent for anything already cloned or forked. (Open.)** See `PREMIUM-HISTORY-REMEDIATION.md`.

### Medium

**M-1 (fixed). The server signed any well-formed path.** `get-asset-url` validated syntax but not membership, so an entitled account could obtain a signed link for any object in the bucket, whatever the gateway manifest said. Fixed: server allowlist generated from the same inventory, with a drift test. Reproduce on the old code: ask for a syntactically valid unlisted path while entitled; it was signed. Mutants M4 (server) and M4b (gateway) are caught.

**M-2 (fixed). No rate limiting.** An entitled or even trial account could request unlimited links. Fixed per account (60 calls/minute, 1500 paths/5 minutes, 429 + `Retry-After`), memory-bounded. Residual: per instance, resets on restart, no pre-sign-in IP limit, cannot stop a paying user from saving what they may see. Platform-level limiting is still recommended. Mutant M10 caught.

**M-3 (fixed). Case-colliding names could share or corrupt storage keys on a case-insensitive store.** Two pairs: `Cardiac_Rhythm_Decision_Simulator_V2/v2` and `…V3/v3`. A case-folding store would silently overwrite one with the other, and a case-insensitive checkout would hold only one working-tree copy. Fixed with reversible lower-case canonical keys (782 of 897 keys equal the path; 115 are encoded) and upload/removal reading those two files from git. 15 existing protected videos keep their keys. Mutants M8, M9 caught. Residual: the repository still has the two case-colliding file names (hygiene); originals were not renamed or deleted.

**M-4 (fixed on this branch). First-visit race.** The gate script could request a premium script before the worker controlled the page; it 404'd. The fix (`ccuGateway.controlled()`, gate waits for it) is already present in base commit `4b3f486`; this audit's boundary tests (b01, b03, b07) confirm it in a real browser.

**M-5 (open). Revocation window is unproven.** About one minute by design with the default 60 s link, up to five minutes if configured; storage/CDN caching of signed responses is unobserved; in-flight streams and saved copies are outside any bound. `PREMIUM-REVOCATION-WINDOW.md`. Requires staging.

**M-6 (open). Bucket and storage policies are unverified.** A source-level check shows the migration creates a private bucket, but a permissive pre-existing policy on `storage.objects` cannot be ruled out locally. Added `supabase/sql/ccu-premium-bucket-verify.sql` (read-only). Requires staging.

### Low

- **L-1 (fixed).** `%2f`/`%5c` in a premium address were decoded ambiguously; now refused (M12 caught).
- **L-2 (open).** A restored browser tab with no other open page is sent to the landing page (fails closed). Recommend `404.html` load the access libraries or remember the return URL.
- **L-3 (open).** The worker falls back to the network if its manifest cannot load. Harmless in strict mode once public copies are gone; returns the public copy in transition.
- **L-4 (open).** `404.html` hard-codes `/ccu-gateway-sw.js` and scope `/`; breaks if hosted under a sub-path.
- **L-5 (open).** The manifest and file names are publicly readable (reveal what exists, not contents).
- **L-6 (open).** Objects are not uploaded with an explicit `no-store` cache-control; signed responses might be cacheable by a CDN. The live-check script now reports cache headers as INCONCLUSIVE if cacheable. Requires staging.
- **L-7 (open).** Rate limiting is not applied before authentication, so unauthenticated floods hit the auth call first. Platform-level protection recommended.

## Tests executed (this audit)

All **Locally verified** unless noted:

- Mutation runner: 18 mutants, 18 caught, 0 survived.
- Node suite: 400 tests, 400 passed.
- Database (real PostgreSQL): 201 passed.
- Edge function bundle execution (real Deno 2.1.4 and 2.9.6 against PostgreSQL): 98 passed.
- Apple Deno build: 23 passed.
- Gateway browser (real Chromium + real worker, fake server) **Simulated**: 17 passed.
- Boundary browser **Simulated**: 15 passed (STRICT vs TRANSITION).
- Admin UI browser **Simulated**: 26 passed.
- Access browser **Simulated**: 43 passed.
- `tsc`, `bundle-edge-functions --check`, inventory/manifest/keys `--check`: clean.

## Tests NOT executed

Everything in `PREMIUM-DEVICE-TEST-PLAN.md` (iPhone Safari, Android Chrome, desktop Chrome/Safari, Firefox); any measurement against real Supabase or CDN (signed-URL expiry, replay, cache headers, listing/enumeration, bucket policies, revocation timing); `premium-live-check.mjs` against staging; any history rewrite; any real upload or removal; GitHub raw/fork/search-engine exposure checks; load testing of the rate limiter; behaviour when the platform runs several function instances.

## Remaining public exposure

All 897 premium files stay public on `main` and in history (plus 42 deleted files in history). The 57 public-required files and the 238 repository-internal files are by design. Nothing in this audit reduced that exposure.

## Recommended architecture changes

1. Go to strict mode only in the real migration; never leave transition mode live.
2. Remove public copies only after a verified bucket (`premium-migrate --verify`) and staging proof.
3. Add a platform-level rate limit (and bot protection) in front of `get-asset-url`.
4. Upload objects with `cache-control: private, no-store` where storage allows; confirm with `premium-live-check`.
5. Let `404.html` handle restored tabs (return URL) and make the worker path/scope configurable.
6. Rename the case-colliding repository files in a future, separately approved change (keys already tolerate them).
7. Consider a second line of defence: a per-account daily path budget and alerting on unusual download volume.
8. Decide the history option (accept / rewrite / new repository) with the owner.

## Safe staging migration sequence (for approval; not executed)

1. Create a separate staging Supabase project and test accounts (no real customer data).
2. Run `ccu-premium-bucket-verify.sql`; save output.
3. `premium-migrate --plan`, then upload to the staging private bucket from git-sourced bytes; `--verify`.
4. Deploy the Edge Functions to staging; set `PREMIUM_BUCKET`, keep `PREMIUM_URL_TTL` at default.
5. Serve a **staging copy of the site in strict mode with public copies removed**.
6. Run `premium-live-check.mjs`; run the device matrix; measure revocation; record cache headers.
7. Independent review of the results.
8. Only then request approval for production: migration, strict mode, removal, deployment, history decision. Each is a separate approval.

## Requires independent human review

The design, the service-worker boundary reasoning, rate limiter parameters, the revocation analysis, the choice of canonical key scheme, every item in "Tests NOT executed", and the interpretation of the Supabase platform's behaviour.

## Verdict

See the final report for the verdict wording and the exact commit.
