# Independent reviewer onboarding: START HERE

**Status: IMPLEMENTATION FREEZE.** The implementation team has stopped changing code. This repository state is prepared for review by people who did not write it. Everything the team wrote about its own work, including all "passed" statements, is a **self-audit and is not independent**. Please do not rely on it; use it to find what to test.

**Nothing here protects anything yet.** The 897 premium files are still public. No staging environment exists. No provider sandbox, real device or live bucket has been tested.

## 1. Repository, branch, exact commits

| Item | Value |
|---|---|
| Repository | `https://github.com/apoorvabeats-cyber/ards-interactive-simulator` (public) |
| Branch under review | `feature/ccu-premium-content-protection` (no pull request; stacked on #60) |
| **Application code under review** | **`63f285d`** (unchanged since) |
| Premium branch base | `4b3f486` |
| PR #59 (open, ready, base `main`) head | `e7c29d9588a232188b57fc6a49ad34e1fc626050` |
| PR #60 (open, **draft**, base = #59's branch) head | `e264a992ed597258ab9c6a58dfa0247ce06f2504` |
| Branch tip when this file was written | `339a687`; this file and the frozen-findings register are added in the one commit after it. The exact final tip is stated in the handoff message and by `git rev-parse origin/feature/ccu-premium-content-protection` |

Commits after `63f285d` change documents, the generated inventory files, the retirement of the legacy uploader and its test, and the mutation runner. They do not change application code. Prove it yourself:
```
git merge-base --is-ancestor 63f285d HEAD && echo "63f285d is an ancestor"
git diff --stat 63f285d..HEAD -- supabase/functions supabase/functions-bundled supabase/sql critical-care-universe ccu-gateway-sw.js 404.html index.html
#   the second command must print nothing
git diff --name-only 63f285d..HEAD | grep -v '^supabase/security-review/'
#   lists only: .github/legacy-disabled/..., scripts/legacy/..., scripts/migrate-assets.mjs, tests/access/premium-legacy-guard.test.mjs,
#   tests/security/mutation-runner.mjs, supabase/README-access.md, PREMIUM-MUTATION-RESULTS.md, PREMIUM-EXPOSURE-AUDIT.md, premium/inventory.csv, premium/exposure-history.csv
for n in 59 60; do gh api repos/apoorvabeats-cyber/ards-interactive-simulator/pulls/$n --jq '.head.sha'; done
```
If any head or ancestry differs from the table, report it as a discrepancy before starting.

## 2. Which brief is yours

- **Web and cloud security reviewer:** `supabase/security-review/brief-A-web-cloud-security.md`
- **Payment security reviewer:** `supabase/security-review/brief-B-payment-security.md` (and `09-razorpay-isolation-risk.md`, `10-owner-decisions-pending.md`)
- Both: `supabase/security-review/README.md` (index and the evidence labels LOCAL / SIMULATED / STAGING-VERIFIED / UNVERIFIED), `04-known-issues-and-exposure.md`, `11-final-handoff-checklist.md`.

## 3. Local dependencies

| Need | Tested with | Used for |
|---|---|---|
| git, Node.js 20 or newer | Node 22.23 | all node tests, scripts |
| Deno 2.1.4 **and** 2.9.6 | both | `tests/runtime/bundle-exec.test.mjs` (hosted Supabase is compatible with 2.1.4); install through `tests/runtime`'s `npm install` (2.1.4) and a second binary for 2.9.6 |
| PostgreSQL 17 | `embedded-postgres` via `tests/db` (`npm ci`) | `tests/db`, bundle execution; **PostgreSQL will not run as root**: use a normal user |
| Python 3 + Playwright + Chromium | Python 3.13 | `tests/access/*.py`, `tests/admin-ui/browser.py` |
| TypeScript compiler (optional) | 7.0.2 | type-check the Edge Functions (the team's config is not in the repository) |
| `gh` (GitHub CLI), read-only token (optional) | | checking PR heads |

No Supabase project, Razorpay, Apple or Google credential is needed for any local step. **Do not create or paste any.**

## 4. Reproduction commands (all offline, none touches a live system)

```
git clone https://github.com/apoorvabeats-cyber/ards-interactive-simulator.git && cd ards-interactive-simulator
git checkout feature/ccu-premium-content-protection

# generated files must match the source (drift checks)
node scripts/premium-inventory.mjs --check ; node scripts/premium-manifest.mjs --check
node scripts/premium-keys.mjs --check      ; node scripts/bundle-edge-functions.mjs --check

# node tests (includes the legacy-tool guard)
node --test supabase/functions/_shared/*.test.mjs tests/access/*.test.mjs critical-care-universe/shell/*.test.mjs $(find critical-care-universe/universe -name '*.test.mjs' -not -path '*/node_modules/*')

# real PostgreSQL + fake Razorpay/stores (run as a non-root user)
(cd tests/db && npm ci && npm test)

# Edge Function bundles under real Deno against PostgreSQL (see tests/runtime/README.md)
(cd tests/runtime && npm install && DENOS=2.1.4=/path/to/deno214,2.9.6=/path/to/deno296 node --test --test-force-exit bundle-exec.test.mjs && node run-apple-deno.mjs)

# real Chromium + real service worker against a FAKE server (SIMULATED)
python3 tests/access/gateway-browser.py ; python3 tests/access/gateway-boundary-browser.py
python3 tests/access/browser.py ; python3 tests/admin-ui/browser.py     # each takes several minutes

# mutation testing: introduces 20 deliberate defects one at a time and requires tests to fail; needs a CLEAN tree, reverts each change
node tests/security/mutation-runner.mjs

# legacy tool guard: covered by tests/access/premium-legacy-guard.test.mjs (run with the node tests above)
# by hand: run the retired stub at scripts/migrate-assets.mjs with Node and any arguments; it must print RETIRED and exit 2.
# Run the guarded copy in scripts/legacy/ with Node and no override variable; it must print REFUSED and exit 2.
```
Results the team recorded: at the code commit `63f285d` (see `supabase/security-review/03-revocation-keys-tests.md`) and again on the freeze day (below). Treat both as claims to check.

**Freeze-day rerun, 2026-12-06, on tip `339a687` (application code identical to `63f285d`), by the implementation team:**

| Suite | Result | Label |
|---|---|---|
| Drift checks (inventory, manifest, key mapping, 18 bundles), `tsc` | clean | LOCAL |
| Node tests (includes 7 legacy-guard tests) | 407 / 407 | LOCAL |
| Database, real PostgreSQL | 201 / 201 | LOCAL |
| Bundles under real Deno 2.1.4 and 2.9.6 | 98 / 98 | LOCAL |
| Apple Deno build | 23 / 23 | LOCAL |
| Gateway browser / boundary browser (fake server) | 17 / 17, 15 / 15 | SIMULATED |
| Admin UI browser / access browser (fake server) | 26 / 26, 43 / 43 | SIMULATED |
| Mutation testing, one full run of 20 defects | 20 caught, 0 survived, tree verified clean | LOCAL / SIMULATED |
| STAGING-VERIFIED anything | none | |

## 5. Security boundaries (what you may and may not do)

- **No production.** Do not call, scan, load-test or log in to `criticalcareuniverse.in` or the production Supabase project (its URL is public in `critical-care-universe/auth/config.js`; that does not authorise testing it). Reading public pages and the public repository is fine.
- **No real money, no real customer data.** No real payment; no `rzp_live_` key; test-mode credentials only, supplied by the owner for a **separate staging project that does not exist yet**.
- **Do not run the retired uploader** or any migration, upload, removal, history or deployment tool against any project. Do not run `scripts/premium-remove-public-copies.mjs --apply` in a working copy you care about.
- **No secrets in files, chat, issues or reports.** If you find one, report where, not what.
- **Staging steps need the owner's approval first** (`06-staging-runbook.md`). The mutation runner and tests only touch the local tree.
- Treat the owner (Dr. Apoorva Chandra) as the only person who can approve a live action or decide policy. The two open policy questions (partial refund; open dispute) are hers, not yours.

## 6. Expected deliverables

Each reviewer returns one written report containing: scope and commits you tested (hashes); a findings list (severity, description, reproduction steps, evidence label you can honestly assign, suggested fix); explicit answers to your brief's questions (Q1-Q12 for web/cloud; the eight review topics and the Razorpay isolation question for payments); a list of what you did **not** test; any discrepancy with the team's claims; a verdict on what must be closed before staging, and before production. A finding may be labelled STAGING-VERIFIED only if you observed it on a staging project.

## 7. Critical findings register (FROZEN)

These are held at their current severity. **They may be downgraded only with independent evidence** (your own observation, with reproduction), never on the team's say-so.

| ID | Finding | Severity | Evidence today |
|---|---|---|---|
| F1 | **897 premium files (401.8 MB) are public** on `main` and fetchable without sign-in | High | inventory (LOCAL list); live fetch UNVERIFIED |
| F2 | **Git history exposure**: the 897 files plus 42 deleted files are in public history, reachable from clones, forks, old commits and PR refs; permanent for existing copies | High | documented |
| F3 | **Strict mode is not staging-verified.** Transition mode (current default) provides no protection; strict mode is tested only against a fake server and storage | High | SIMULATED |
| F4 | **Razorpay test/live isolation gap (P-1):** no runtime or database check of the key mode; Razorpay payments are always stored `environment = 'Production'`; a production project with test keys would accept test payments into the production ledger undetected | High if misconfigured | source review (LOCAL); behaviour UNVERIFIED |
| F5 | **No real provider sandbox tests** (Razorpay, Apple Sandbox, Google licence testers, real notification delivery); no native billing app exists; 62 staging scenarios BLOCKED | High (blocks live payments) | none |
| F6 | **No real-device tests** (iPhone Safari, Android Chrome, desktop Chrome/Safari, Firefox) | Medium-High | none |
| F7 | **No production bucket verification**: the bucket-verify SQL has never been run; production bucket and policy state is unknown; revocation window and signed-URL caching are unmeasured | Medium-High | UNVERIFIED |

Other open items (rate limiter per instance, restored-tab bounce, all-or-nothing entitlement, public manifest, etc.) are in `04-known-issues-and-exposure.md`.

## 8. Pending owner decisions (not for you to decide)

D1: does a partial refund change paid-through access? D2: does an open dispute pause access? Both PENDING, neither implemented (`10-owner-decisions-pending.md`).
