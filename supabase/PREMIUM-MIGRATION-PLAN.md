# Premium content migration plan (Phase 4)

**Nothing below has been run against production.** Every step needs the owner's explicit approval. Do it on STAGING first.

| Step | Action | Command / owner | Reversible? |
|---|---|---|---|
| 1 | Create or verify the private bucket | Run `supabase/sql/ccu-premium-bucket.sql` in the SQL editor (idempotent; it forces `public=false` and drops any hand-made policy). Set `PREMIUM_BUCKET=ccu-premium` and optionally `PREMIUM_URL_TTL` as function secrets. | yes |
| 2 | Upload all premium files | `node scripts/premium-migrate.mjs --plan` (offline dry run: `MIGRATION-DRY-RUN.md`), then `--upload --project-ref <ref>` with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the environment only. Never overwrites (`x-upsert: false`); the project ref must match the URL. | yes (delete objects) |
| 3 | Verify with sizes and SHA-256 | `--verify --project-ref <ref>` downloads every object and writes `verified-upload.json` only if **all** match. | n/a |
| 4 | Update references | None needed: the gateway answers the existing URLs. `404.html`, `ccu-gateway-sw.js`, `auth/gateway.js` and the manifest ship with the branch. | yes |
| 5 | Authorized delivery | Deploy the hardened `get-asset-url` (bundle `supabase/functions-bundled/get-asset-url.ts`). | yes (redeploy) |
| 6 | Make a private backup | `scripts/premium-backup.sh` (tar.gz outside the repo plus SHA-256). Store it somewhere private. | n/a |
| 7 | Remove public copies from the deployed app | Dry run: `node scripts/premium-remove-public-copies.mjs`. Apply: `--apply --confirm REMOVE-PUBLIC-COPIES --backup-sha256 <hash>`. Refuses unless every file is verified and unchanged; `git rm`, records `removed.json`, switches the manifest to **strict**. Then commit, review, and deploy as a normal PR. | yes (`git revert`; backup) |
| 8 | History | See below. Needs separate approval. | **no** |
| 9 | Invalidate caches | After the deploy, the Pages edge and browser caches clear in about 10 minutes (GitHub-set). For anything older, ask GitHub Support to purge cached views after a history rewrite. Verify with `tests/sandbox/premium-live-check.mjs`. | n/a |
| 10 | Rollback | see below | n/a |

`Do not delete a source asset until the replacement is verified` is enforced by code: step 7 refuses without step 3's proof.

## History (step 8)
All 897 premium files, and 42 files deleted earlier, are in the public history (~991 MiB pack, 1213 commits). Removing files from the tree does not remove them from `git clone`, `raw.githubusercontent.com` at older commits, other branches, tags, or forks. Options:
1. **Rewrite** with `git filter-repo --invert-paths` (or BFG) for the premium paths, force-push all branches and tags, delete stale branches/PR refs, ask GitHub Support to purge cached views and unreachable objects. Breaks every clone, open PR (#59, #60 must be rebased) and any fork keeps its copy.
2. **New private repository** for premium sources, keeping this one as the public shell. Cleanest; most work.
3. **Accept** that already-published versions are public, and rotate/replace premium content over time.
**Not done. A rewrite needs your explicit approval and a freeze of open PRs.** Treat the already-exposed content as permanently public unless step 1 or 2 is carried out.

## Rollback and recovery
- Before step 7: nothing public changed. Stop at any point; the gateway is in `transition` mode and public copies still serve.
- After step 7: `git revert` the removal commit (public copies return; set the manifest back to `transition` with `node scripts/premium-manifest.mjs --mode transition`), or restore from the backup archive (hash recorded in `removed.json`). Objects in the bucket are untouched by either.
- Gateway failure in the field: unregister is not needed; revert the deploy. `strict` mode returns 404 rather than leaking, so a broken bucket fails closed.
- Lost bucket: re-run step 2 from the repository history or the backup archive.

## Note (8 Dec): the access check was added to the simulator pages
The page `<head>` of 139 app pages now loads `critical-care-universe/auth/guard.js`, so the free-trial clock keeps running on every page (see `tests/access/guard-coverage.test.mjs`). Those premium files therefore have new bytes. The inventory, upload plan and dry-run report are regenerated. **The staging bucket still holds the earlier bytes of these files**, so `--verify` on staging will report them as different until they are replaced. The upload never overwrites, so replacing them means deleting those objects first, which needs the owner's approval. The production bucket does not exist yet, so nothing there is affected.
