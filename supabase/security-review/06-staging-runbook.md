# 6. Staging deployment sequence for premium protection (NOT EXECUTED)

**Nothing in this file has been run.** Every step needs the owner's explicit approval and must be done only in a **separate** staging Supabase project and a **separate** staging site. Stop and report at any failed check. No production secret, key, data or hostname appears in any step. Provider payment sandboxes are a parallel track (file 07, and `supabase/STAGING-GUIDE.md`).

## Roles and prerequisites (all missing today)

| Needed | Why | Status |
|---|---|---|
| A new Supabase project (`ccu-staging`), its 20-letter reference | The only place any step below may touch | **Does not exist** |
| Owner-held staging credentials, supplied through a secret store or an environment variable of the session, never pasted in chat or files | Service-role key for migration/upload; test-account tokens for the live check | **Not provided** |
| A staging **site** on its own https hostname that is NOT `criticalcareuniverse.in` and NOT the production Pages deployment, with a copy of the code whose `auth/config.js` points at the staging project | Service workers need https; real devices need a reachable address | **Does not exist** |
| Test accounts on a test e-mail domain: unentitled, entitled (beta/paid), expired | Entitlement matrix | **Do not exist** |
| Private backup archive of the 897 premium files and its SHA-256 | Required by the removal script | **Not made** |
| Real devices (iPhone Safari, Android Chrome, desktop Chrome/Safari, Firefox) | `PREMIUM-DEVICE-TEST-PLAN.md` | Not run |
| An independent reviewer present or briefed | File 08 | Not assigned |

Practical note: the owner works from an iPhone with no desktop. Shell steps run in the cloud session; steps that need a dashboard (creating the project, secrets) are the owner's.

The staging site must be built from an **export without Git history** (for example `git archive` of the reviewed commit). A clone would carry all 897 files in history onto a second host.

## Sequence

### 0. Freeze
0.1 Record the reviewed commit hash and `git status` clean. 0.2 Run the safety gates `tests/sandbox/staging-gates.mjs` (project reference is staging and differs from production, confirmed by a named person; API base URL is the staging project's; no live Razorpay key; webhooks point at staging; mail disabled; no real customer data). Any failed gate stops the run.

### 1. Separate Supabase project
1.1 Owner creates the new project. 1.2 Record ref in `STAGING_PROJECT_REF`; production ref in `PRODUCTION_PROJECT_REF` only so the gates can prove they differ. 1.3 Confirm the dashboard URL is the staging project before every dashboard action.

### 2. Database migration (staging SQL editor, in this order)
2.1 `supabase/sql/ccu-access-migration.sql`. 2.2 `supabase/sql/ccu-payment-integrity-migration.sql` (its first statement is a safety check; read `supabase/MIGRATION-payment-integrity.md` first). 2.3 `supabase/sql/beta-access-hardening.sql` (the order in `STAGING-SETUP-CHECKLIST.md` is access, payment-integrity, premium bucket, then beta hardening; the SQL is idempotent, so confirm the order with the reviewer). 2.4 Mark the database as staging: `update public.ccu_deployment set store_mode = 'staging' where id;`. 2.5 Run gate 3 and gate 8 (`ccu_store_mode() = 'staging'`).

### 3. Private `ccu-premium` bucket and storage policies
3.1 Run `supabase/sql/ccu-premium-bucket.sql` (creates the private bucket, 250 MB limit, drops any policy that names the bucket). 3.2 Run `supabase/sql/ccu-premium-bucket-verify.sql` **before uploading anything** and save every result set. Required: bucket private; no public bucket; every policy on `storage.objects` listed and none grants `anon`/`authenticated`/`public` access that includes this bucket; RLS on; no `SELECT` grant that bypasses policies; object count 0. 3.3 Any unexplained row = stop; this is a finding.

### 4. Edge Function deployment (staging only)
4.1 Deploy the 18 bundled functions from `supabase/functions-bundled/` plus `admin-beta` and `delete-account`, each with **Verify JWT off** (each checks the caller itself). 4.2 `get-asset-url` must be the bundle built from commit `63f285d` (`node scripts/bundle-edge-functions.mjs --check` clean). 4.3 Confirm with an unauthenticated POST that it answers 401 and with an OPTIONS from an unknown origin that no CORS header is returned.

### 5. Staging-only secrets (names only; values never in the repo or chat)
`TRIAL_PEPPER` (new, 40+ chars), `ALLOWED_ORIGINS` (the staging site origin only), `ADMIN_EMAILS` (a test admin), `PREMIUM_BUCKET` (`ccu-premium`), `PREMIUM_URL_TTL` (leave unset for the 60 s default; set explicitly only for a planned test), test-mode provider secrets per `STAGING-GUIDE.md` section 2 as needed. Mail secrets unset. Run `staging-gates.mjs` (full) again.

### 6. Asset upload and hash verification
6.1 `node scripts/premium-migrate.mjs --plan` (offline): review `supabase/premium/MIGRATION-DRY-RUN.md`; any problem (collision, size, unsafe path, empty file) stops the run. 6.2 Environment holds `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` of staging only. 6.3 `node scripts/premium-migrate.mjs --upload --project-ref <staging ref>` (refuses if the ref does not match `SUPABASE_URL`; `x-upsert: false`; bytes of the case-colliding names come from git). 6.4 `node scripts/premium-migrate.mjs --verify --project-ref <staging ref>` downloads every object and compares size and SHA-256; `verified-upload.json` is written only if all 897 match. 6.5 Re-run the verify SQL: object count 897. 6.6 Spot check the two case-colliding pairs read back as four different files and that keys with `~` behave in real storage. The older `scripts/migrate-assets.mjs` is now a retired stub and the old workflow is disabled (finding L-11); use only `premium-migrate.mjs`.

### 7. Staging site in transition mode first
7.1 Deploy the history-free export of the same commit to the staging host, `config.js` pointing at the staging project. 7.2 Run `premium-live-check.mjs` anonymous and with the three test tokens; **record that transition mode still serves public copies** (expected; proves the check can see exposure). 7.3 Confirm signed responses' headers (`cache-control`, `age`, cf headers).

### 8. Strict-mode activation and public-copy removal (on the staging export only)
8.1 `sh scripts/premium-backup.sh /path/backup.tar.gz` outside the repository; record the SHA-256. 8.2 Dry run `node scripts/premium-remove-public-copies.mjs`. 8.3 `--apply --confirm REMOVE-PUBLIC-COPIES --backup-sha256 <hash>` **in the staging export** (it `git rm`s the files and sets the manifest to `strict`; it refuses unless every private copy is verified and unchanged). Never run this in the production working copy in this phase. 8.4 Rebuild the manifest check (`node scripts/premium-manifest.mjs --check` shows strict) and redeploy the staging site.

### 9. CDN and cache invalidation (staging host)
9.1 Use the host's purge facility or a new deployment id; wait the host's documented TTL. 9.2 Request each premium path anonymously: expect 404 or sign-in, never content. 9.3 Check an older URL still cached in browsers is refreshed (clear site data, then test; also test a device that visited in transition mode). 9.4 Record the time from deploy to last public hit.

### 10. Live verification (record every result with date, device, build)
10.1 `premium-live-check.mjs` (anonymous + unentitled + entitled + expired). 10.2 Device matrix `PREMIUM-DEVICE-TEST-PLAN.md`. 10.3 Revocation measurement per `PREMIUM-REVOCATION-WINDOW.md` (record seconds). 10.4 Signed-URL replay/expiry/cross-object tests (Q4), cache headers (Q6), bucket policy results (Q3). 10.5 Rate-limit load test with several parallel clients (Q5). 10.6 The reviewer's own tests. 10.7 Only results observed here may be labelled STAGING-VERIFIED.

### 11. Rollback
- Before step 8: nothing public changed; stop. Delete uploaded objects only in staging, and only on the owner's instruction.
- After step 8: redeploy the previous staging export (public copies return); set manifest back with `node scripts/premium-manifest.mjs --mode transition`; objects in the bucket are untouched. Gateway failure fails closed in strict mode (404/503), never public.
- Functions: redeploy the previous bundle. Database: the migrations are additive and idempotent; the payment migration's non-reversible parts are in `MIGRATION-payment-integrity.md` section 2.6 and 8.
- A bad staging project can be discarded whole; it holds no production data.

### 12. Exit criteria for asking to move to production planning
All of: bucket verify clean; 897/897 hashes verified; strict-mode live check shows no anonymous or unentitled access in any category; device matrix recorded; revocation seconds measured; cache headers acceptable; rate-limit behaviour acceptable or a platform limit added; reviewer's written findings closed or accepted by the owner. Production migration, removal, deployment and any history change are **separate approvals** and are not part of this runbook.
