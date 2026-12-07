# Premium content: controlled live verification (Phase 6)

**Local tests do not prove live protection.** Do not claim a URL is protected until this has been run against the real site after the migration and deploy, and recorded.

## Rules
- Test accounts only (one unentitled, one entitled, one expired/revoked), created for this purpose. **Never a real customer's account or data.**
- Tokens go in environment variables (`CCU_TOKEN_UNENTITLED`, `CCU_TOKEN_ENTITLED`, `CCU_TOKEN_EXPIRED`), never on a command line, in chat, or in the repository. The script never prints them.
- Read-only: GET/HEAD and `get-asset-url` calls only. Run in an agreed window. **Staging only in this phase.** Production is not authorised and needs a separate, explicit owner approval (gate 5 in `security-review/19-premium-asset-migration-readiness.md`).

## Run (STAGING ONLY: placeholders, not runnable as written)

**Staging only.** Replace both placeholders with the staging site origin and the staging Supabase project URL, after the owner has approved creating them. Never substitute the production site or the production project. This document gives no production command on purpose.

```
node tests/sandbox/premium-live-check.mjs --site https://<STAGING-SITE-ORIGIN> --per-category 3 \
  --github apoorvabeats-cyber/ards-interactive-simulator \
  --storage-url https://<STAGING-PROJECT-REF>.supabase.co --anon-key-env CCU_ANON_KEY --wait-for-expiry --out live-report.json
```
Exit 0 = no exposure found by these checks, 1 = EXPOSURE FOUND, 3 = INCONCLUSIVE (do not claim protection).

## Matrix: every premium category × four states
Categories: HTML, JS, CSS, JSON, image, audio, video, GLB (and text). The script samples each.

| State | Expected |
|---|---|
| Anonymous | no premium bytes: 401/404 on the site, 404 on raw GitHub, bucket listing refused, public-bucket URL refused, `get-asset-url` with only the anon key refused |
| Signed in, not entitled | `get-asset-url` 402/403; no link |
| Entitled (paid, beta, active trial) | link works, bytes match the repository SHA-256, link bound to its file, lifetime ≤ 300 s |
| After expiry / cancellation end / beta revoked / trial ended | 402/403 after the ~90 s window; an old link fails after its TTL |

## Manual checks the script cannot do (on real devices)
- iPhone Safari and Android Chrome: first visit installs the gateway; the landing → login → app flow opens; a premium page deep link opens after sign-in.
- Video seeking (Range) on the largest MP4s; GLB loading; audio playback.
- Private/incognito window, and a different browser, with no session: premium deep link ends at the landing page.
- After sign-out: premium URLs return to 401 within one page load.
- CDN: ~10 minutes after the deploy, repeat the anonymous checks; stale copies must be gone.
- Raw GitHub at an older commit, and a fresh `git clone`: still public until history is rewritten. Record it.

Record: date, who ran it, site and commit, report file, and every INCONCLUSIVE with its reason.
