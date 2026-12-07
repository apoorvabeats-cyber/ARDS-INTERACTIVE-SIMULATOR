# 19. Premium asset migration readiness gate

**Status: NOT READY. Nothing has been migrated, uploaded, deleted, deployed or created.** This is the implementation team's own readiness statement, not an independent review. It consolidates; it does not replace the sources below. Evidence labels are defined in section D. No item in this file is STAGING-VERIFIED, because no staging environment exists.

Written at branch `feature/ccu-premium-content-protection`, HEAD `80fc614`, 2026-12-06. Counts that change with tracked files are stated with their source and must be re-checked at use (`node scripts/premium-inventory.mjs --check`).

## Sources (referenced, not copied)

| Topic | Document |
|---|---|
| Ten-step plan, history options, rollback | [`PREMIUM-MIGRATION-PLAN.md`](../PREMIUM-MIGRATION-PLAN.md) |
| Staging sequence, steps 0–12, prerequisites, exit criteria | [`06-staging-runbook.md`](06-staging-runbook.md) |
| Generated dry run (897 files, 0 blocking problems) | [`../premium/MIGRATION-DRY-RUN.md`](../premium/MIGRATION-DRY-RUN.md) (regenerated; see section F, C-1) |
| Path → storage key, case-collision groups | [`../premium/KEY-MAPPING.csv`](../premium/KEY-MAPPING.csv) |
| Per-file class (premium / public-required / repo-internal) | [`../premium/inventory.csv`](../premium/inventory.csv), policy in `../premium/policy.json` |
| Live check procedure and four-state matrix | [`PREMIUM-LIVE-VERIFICATION.md`](../PREMIUM-LIVE-VERIFICATION.md) |
| Exposure, findings, L-12 | [`04-known-issues-and-exposure.md`](04-known-issues-and-exposure.md) |
| Revocation bound (never measured) | [`../PREMIUM-REVOCATION-WINDOW.md`](../PREMIUM-REVOCATION-WINDOW.md) |
| Owner decisions D1–D4 | [`10-owner-decisions-pending.md`](10-owner-decisions-pending.md) |

---

## A. Current position

- **Premium files: 897** (401.8 MiB, about 421 MB; 421,297,570 bytes). **Public-required: 57.** **Repository-internal: 277** (`premium/inventory.csv`, with this file tracked; 276 at `80fc614`; earlier documents record 251 and 274, see C-2). Policy is deny-by-default, so there is no "uncertain" class.
- **Public exposure is UNRESOLVED (F1).** All 897 premium files are served publicly by GitHub Pages on `main` today. The gateway is in **transition** mode, which still serves the public copies and gives **no protection**.
- **Git-history exposure is a separate matter (F2, decision D4).** About 991 MiB pack, 1,213 commits; 897 files plus 42 deleted files are recoverable from history. Moving files to a bucket and removing public copies does **not** change this. D4 is PENDING and is not decided here.
- **Not done:** no bucket, no upload, no strict-mode run, no public-copy removal, no history change. Production project state has not been inspected (04, L-12: a bucket named `ccu-premium` may already exist for an older mechanism, so staging must not assume an empty production).
- Pre-existing, not changed by this file: F3–F8 and D1–D4 stay as frozen.

## B. Missing staging prerequisites

Each stays **NOT READY** until the evidence in the right-hand column exists and is attached. "It was planned" or "the runbook describes it" is not evidence.

| # | Prerequisite | Status | Evidence required to change the status |
|---|---|---|---|
| B1 | Separate Supabase **staging project** (never the production project) | NOT READY | Owner-confirmed project reference, different from production; recorded in the staging log. The migrate script already refuses if `--project-ref` differs from the reference inside `SUPABASE_URL`. |
| B2 | **Staging-only credentials and secrets** (service role, `TRIAL_PEPPER`, `ALLOWED_ORIGINS`, `ADMIN_EMAILS`, `PREMIUM_BUCKET`, `PREMIUM_URL_TTL`) | NOT READY | Owner confirms in chat that they were created for staging only and are held by the owner; no value appears in any file or message. Reviewer or team never receives production secrets. |
| B3 | **Private `ccu-premium` bucket** on staging | NOT READY | Output of `ccu-premium-bucket-verify.sql` on staging: bucket exists, `public = false`, no policy for anon or authenticated users, object count 0 before upload. |
| B4 | **Staging application origin** (own https hostname, built from a history-free export, not the production domain) | NOT READY | URL, plus proof the export contains no premium public copies in strict runs and no Git history. `ALLOWED_ORIGINS` set to this origin only. |
| B5 | **Test accounts**: beta, trial, paid, expired, unauthorised (unentitled) | NOT READY | Five accounts on a test email domain, each state confirmed in the staging database (not by assumption). The live-check script takes tokens only from `CCU_TOKEN_*` environment variables. Real payments are not used; see section E. |
| B6 | **Backup and checksum verification** | NOT READY | Private archive of the 897 files created by `scripts/premium-backup.sh`, its SHA-256 recorded, restore test done on a scratch copy, and that hash equal to the `--backup-sha256` value later supplied. Per-file SHA-256 in `upload-plan.json` matches the working tree (checked offline, section F C-1). |
| B7 | **Browser and device test resources** | NOT READY | Real iPhone Safari, Android Chrome and a desktop browser pass or fail results (F6). The service worker, caches and HTTP/2 behaviour cannot be proven by the local browser suites. |

Also missing (carried from 06): an independent reviewer (none is engaged), the DB migration order confirmation (06 step 2.3, "to be confirmed with the reviewer"), and a deployed `get-asset-url` on staging (18 bundles from `63f285d`).

---

## C. Failure and rollback table

**Critical rule (all rows): never silently fall back to public delivery for premium assets.** In **strict** mode every failure must end as 404 or 503 with no premium bytes. The public fallback exists only in **transition** mode, which is today's state and is itself the exposure; it must never be entered *because* something failed. Every fallback needs a visible log line and an owner decision. Exact status codes per case are UNVERIFIED until observed on staging.

"Rollback" means the plan's rollback (PREMIUM-MIGRATION-PLAN step 10, runbook step 11): before public copies are removed nothing public changed; after, `git revert` or restore from the backup archive and `node scripts/premium-manifest.mjs --mode transition`. A rollback to transition re-opens F1 and is recorded as such.

| # | Failure | Detection | Expected fail-safe behaviour | Rollback action | Evidence required |
|---|---|---|---|---|---|
| 1 | **Incomplete upload** (script stopped, network cut, fewer than 897 objects) | `--upload` reports uploaded / already-there / failed; `--verify` lists `(missing)`; object count on bucket | `verified-upload.json` is not written unless all 897 match, so `premium-remove-public-copies` refuses. Strict mode is not enabled. Re-run is safe (never overwrites, `x-upsert: false`). | Re-run `--upload` then `--verify`. Nothing public was touched, so none needed. If stuck, empty the staging bucket (staging only, owner approval). | `--verify` output 897/897 and a `verified-upload.json` with 897 entries, from staging. |
| 2 | **Checksum mismatch** (size or SHA-256 differs after download) | `--verify` lists the path as differing | Same refusal as row 1. The object is treated as untrusted. No removal, no strict mode. | Delete the single staging object, re-upload from the backup archive, re-verify. Investigate source before retrying. | Verify output with zero mismatches; the mismatched path named and resolved in the log. |
| 3 | **Missing or incorrect key mapping** (path has no object, or object under the wrong key, case-collision pair crossed) | `premium-keys.mjs --check` (drift), `--verify` missing, spot-check of the two case-collision pairs (`Cardiac_Rhythm_Decision_Simulator_V2/v2`, `V3/v3`) and `~` keys | A path with no object returns 404, never another file's bytes. The `PREMIUM_PATHS` allowlist and `assetKey` come from one source (`assets.mjs`). | Correct the mapping source, regenerate, re-upload only the affected keys, re-verify. Do not rename in place on production. | KEY-MAPPING drift check clean; staging fetch of each collision pair returns the right bytes by hash; the regenerated `upload-plan.json` carries the same 115 differing keys as `KEY-MAPPING.csv` (section F, C-1). |
| 4 | **Private bucket unavailable** (outage, wrong name, bucket made public by mistake) | `get-asset-url` errors; bucket-verify SQL shows `public = true` or a policy; live check "anonymous GET of storage URL" succeeds | Strict mode: 503, no bytes. A bucket found **public** is an incident: stop, make it private with `ccu-premium-bucket.sql`, treat objects as exposed. | Re-run the bucket SQL; if the bucket was lost, re-run upload (plan step 10). Keep strict mode failing closed meanwhile. | Verify SQL output private with no anon/authenticated policy; anonymous request to a storage object path denied. |
| 5 | **Signed-URL generation failure** (`createSignedUrl` error, expired service key, wrong `PREMIUM_BUCKET`) | `get-asset-url` returns error for an entitled account; gateway logs | Gateway returns 503 in strict mode; it must not substitute the public path. Entitlement is not weakened to "make it work". | Fix secret or bucket name; if unfixable quickly, rollback to transition **only with owner approval**, recorded as re-opening F1. | Entitled account fetches a premium file with a valid link; the same call with a broken secret returns 503 and no bytes (staging only). |
| 6 | **Entitlement service unavailable** (database or RPC down, timeout) | `get-asset-url` cannot resolve entitlement; error rate | Fail closed: deny, never "assume entitled". No cached positive answer may outlive the revocation bound. | Restore the service. No asset action. A paid user is temporarily denied; that is the accepted failure direction. | Staging test with the entitlement dependency made unavailable: denied for all, including a previously entitled account. |
| 7 | **Service worker not installed or bypassed** (first load, hard reload, private mode, unsupported browser, `fetch` outside the worker) | Live check and device matrix: premium path loaded with no worker active; `ccu-gateway-sw.js` registration state | In strict mode the public copy no longer exists, so a bypass gets 404, not content. In transition mode a bypass **does** get the public copy (that is the exposure). | None needed in strict. If the gateway cannot be made reliable, owner decides: stay in transition (F1 stays open) or hold the cutover. | Real-device results for first visit, reload and bypass cases (F6). Local browser suites are TESTED LOCALLY only. |
| 8 | **Cached URL or revocation delay** (signed link, gateway link cache, browser/CDN caches outlive access) | Timed test: revoke or expire an account, request again; compare with the bound in PREMIUM-REVOCATION-WINDOW | Design bound about 60 s at the default link life (up to 300 s if configured); GitHub Pages edge and browser caches about 10 minutes after public copies are removed. These are **estimates, never measured (F7)**. | Shorten `PREMIUM_URL_TTL` (30–300 s clamp); purge caches; for an urgent revoke, owner decision. | Measured revocation time on staging with real accounts; if it exceeds the documented bound, the document is corrected, not the measurement. |
| 9 | **Premium asset still reachable by a public URL** (copy not removed, history, raw GitHub, a stale CDN, a case-collision twin) | `tests/sandbox/premium-live-check.mjs` anonymous state: exit 1 EXPOSURE FOUND; sample of premium paths over raw GitHub and the site | The live check treats any anonymous 200 as exposure and exits 1; exit 3 (INCONCLUSIVE) is **not** a pass. | Remove the public copy (plan step 7) and re-check; for history, only through D4. Until D4, raw GitHub at older commits and a fresh clone stay public. | Anonymous exit 0 on staging **and** the written statement that history exposure (F2) remains open. A clean live check never closes F2. |
| 10 | **Existing application modules break after migration** (a simulator or public page references a file now classified premium, or a required public file removed) | `premium-manifest.mjs --check`, reference scan behind `inventory.csv` (57 public-required), module smoke on staging, gateway boundary tests | Public-required files stay public by policy; a premium reference that fails shows a clear denied state, never a blank success. | `git revert` the removal commit or restore from the backup archive; set manifest to transition. Nothing is lost because the bucket copy and archive remain. | Staging smoke of every module group with beta, paid and unentitled accounts; the 57 public-required files fetch anonymously; admin and payment pages unaffected. |

---

## D. Evidence classification

Labels are exact. A label is never raised without the evidence in its definition; when unsure, use the lower one.

| Label | Meaning |
|---|---|
| **IMPLEMENTED** | Code, SQL, script or document exists in the repository. Says nothing about whether it works. |
| **TESTED LOCALLY** | An automated test or run on the team's own machine passed (node, DB, Deno, local browser suites). Local network, local service worker, no real Supabase Storage. |
| **SIMULATED** | Passed against a model or stub of the provider or environment (for example the access matrix). Not the real service. |
| **STAGING-VERIFIED** | Observed on a real separate staging project, origin and devices, with the evidence attached. **No item in this file has this label.** |
| **UNVERIFIED** | Asserted, designed or estimated, not observed. Includes anything that depends on GitHub, Supabase, a CDN or a real device. |

| Item | Label |
|---|---|
| Inventory, key mapping, manifest and bundle drift checks | IMPLEMENTED, TESTED LOCALLY (clean at `80fc614`) |
| `premium-migrate.mjs --plan`, `--upload`, `--verify` logic and refusals | IMPLEMENTED, TESTED LOCALLY against stubs (`tests/access/premium-migration.test.mjs`); real upload UNVERIFIED |
| `premium-remove-public-copies.mjs` refusal rules | IMPLEMENTED, TESTED LOCALLY; applying it on a real tree UNVERIFIED |
| `get-asset-url` check order, allowlist, TTL clamp, rate limit | IMPLEMENTED, TESTED LOCALLY; per-instance rate limit under load UNVERIFIED |
| Gateway strict mode fails closed | IMPLEMENTED, TESTED LOCALLY (local browsers); real devices and real worker lifecycle UNVERIFIED (F3, F6) |
| Access matrix (entitled / expired / unentitled) | SIMULATED |
| Private bucket SQL and verify SQL | IMPLEMENTED; run on a real project UNVERIFIED (F7) |
| Revocation bound about 60 s; cache clearing about 10 min | UNVERIFIED |
| Public exposure ended | **No.** F1 open; UNVERIFIED that any real bucket holds the files |
| Git-history exposure ended | **No.** F2 open; depends on D4 |
| Razorpay isolation fix (F4) | Source reading only; fix NOT IMPLEMENTED (D3 pending); behaviour UNVERIFIED |
| Live verification against staging | Not run. 62 staging scenarios BLOCKED (F5) |

---

## E. Owner approval gates

Seven separate gates. **None is presumed or granted by this file, by a document being written, or by the owner approving the previous gate.** Each is a distinct, explicit, written approval from the owner in chat, naming what it covers. Approval of one never carries to another, and silence is not approval.

| Gate | Approval | What it unlocks | Does **not** unlock | Prerequisites (from B) |
|---|---|---|---|---|
| **1** | **Creating staging infrastructure** | Creating the staging Supabase project and staging site | Any secrets, any asset upload | none |
| **2** | **Supplying staging-only credentials** | Owner placing staging secrets where the tools read them (environment only, never in files or chat) | Starting migration; any production secret | B1 |
| **3** | **Starting the staging migration** | DB migrations on staging, private bucket, `get-asset-url` deploy, upload and `--verify` on staging, transition-mode checks | Strict mode; removing anything | B1–B6 (B3 verified first with the SQL) |
| **4** | **Activating strict mode in staging** | Strict manifest and removal of public copies **on the staging export only**; live check; device matrix | Anything on production | Gate 3 outcome 897/897 verified; B4, B5, B7 |
| **5** | **Authorising production cutover** | Considering the production plan after the exit criteria in 06 are met with evidence | Removing public copies from production | Gates 1–4 complete, STAGING-VERIFIED evidence reviewed, independent review reported (not by this team), D3 decided if payments are in scope, production project state (L-12) inspected |
| **6** | **Removing public copies from the production deployment** | `premium-remove-public-copies --apply` on production with `--confirm REMOVE-PUBLIC-COPIES --backup-sha256 <hash>` | History rewrite | Gate 5, production upload verified 897/897, backup hash recorded |
| **7** | **The separate D4 Git-history decision** | One of: rewrite with `git filter-repo --invert-paths`, new private repository, or accept the exposure | Anything else. Not a consequence of gates 1–6. | Owner's own choice; breaks clones and open PRs #59 and #60 if rewritten; forks keep copies |

Rules for every gate: no real or sandbox payments are used; the Rs 580/month price, no-voluntary-refund policy, 15-minute trial and beta rules are untouched; D1–D4 are not decided by the team; reviewers are not contacted by this file; an unattended run holds at the gate.

---

## F. Contradictions found while writing this file, and their correction

All five were corrected in one documentation-and-generated-planning-data round (owner-approved, narrow scope). No asset, upload, SQL, Edge Function, application code, storage policy, infrastructure or production setting was touched. These corrections do not change any evidence label in section D and do not make anything STAGING-VERIFIED.

| ID | Finding | Status and how it was corrected |
|---|---|---|
| C-1 | `upload-plan.json` and `MIGRATION-DRY-RUN.md` were generated at `4b3f486`, before the canonical case-safe keys (`99f0bfb`). They recorded 1 key differing from its path; `KEY-MAPPING.csv` and a fresh plan give 115. | **Corrected.** Regenerated with the offline planning command (`node scripts/premium-migrate.mjs`, no flag; reads local files only, no network, writes the two files). Checked afterwards: 897 files; 421,297,570 bytes; 0 problems; paths equal the inventory's premium set and the key mapping; size and SHA-256 of every file recomputed from the working tree, 0 mismatches; every key equals the `KEY-MAPPING.csv` storage key; 897 unique keys, 115 differ from the path; the only field that changed against the old plan is `key` (115 entries). |
| C-2 | Repository-internal count: 251 / 274 recorded, 276 in the inventory at `80fc614`. | **Reconciled.** 277 with this file tracked (inventory regenerated and `--check` clean). README and file 17 now list the counts with their commits and name `inventory.csv` as the source. Premium 897 and public-required 57 unchanged. |
| C-3 | Dry-run said "401.8 MB"; the unit is MiB. | **Corrected** in the dry-run (and in the label strings of its generator, so a regeneration cannot bring "MB" back): "401.8 MiB (421.3 MB decimal)" and a MiB column. Other documents outside this package that still say "401.8 MB" (for example `PREMIUM-SELF-AUDIT.md`, `PREMIUM-HISTORY-REMEDIATION.md`, `PREMIUM-EXPOSURE-AUDIT.md`, one line of `README-access.md`) were not in scope and are unchanged. |
| C-4 | `PREMIUM-LIVE-VERIFICATION.md` example targeted the production domain. | **Corrected.** The example now uses `https://<STAGING-SITE-ORIGIN>` and `https://<STAGING-PROJECT-REF>.supabase.co`, is marked STAGING ONLY and not runnable as written, and says production needs separate owner approval (gate 5). No production command remains in that file. |
| C-5 | `README-access.md` Part 5 said "5-minute" signed link. | **Corrected.** It now says 60 seconds by default, `PREMIUM_URL_TTL` clamped to 30-300 seconds (a missing or non-numeric value gives 60), matching `assetTtl` in `functions/_shared/assets.mjs`. The 15-video wording and the transition-mode fallback sentence in that paragraph were not changed. |
