# 2. get-asset-url, storage policy, rate limiting, cache control

Evidence legend: see `README.md`. Source: `supabase/functions/get-asset-url/index.ts`, `_shared/assets.mjs`, `_shared/ratelimit.mjs`, `_shared/premium-paths.mjs`, `_shared/server.ts`.

## 2.1 get-asset-url: order of checks (nothing is signed before step 6)

| # | Check | Failure answer | Evidence |
|---|---|---|---|
| 1 | POST only; body is JSON, at most 20,000 bytes; CORS origin allowlist (fails closed) | 405 / 400 / 413 | LOCAL |
| 2 | Token validated by Supabase Auth `getUser` on every call; e-mail must be verified | 401 / 403 | LOCAL against a fake Auth; real Auth UNVERIFIED |
| 3 | 1 to 20 paths | 400 `bad_request` | LOCAL |
| 4 | Rate limit per account (see 2.3) | 429 + `Retry-After` | LOCAL; multi-instance UNVERIFIED |
| 5 | Path syntax `ASSET_PATH_OK`: string, <= 200 chars, `^[A-Za-z0-9][A-Za-z0-9 /_.-]*$`, no `..`, no `//`, no segment starting with a dot (hidden files), no trailing whitespace, ASCII only (spaces inside a name are allowed). Rejects traversal, backslash, percent forms, Unicode look-alikes, full-width dots/slashes, zero-width and control characters | 400 `bad_path` | LOCAL (fuzz + named cases) |
| 6 | Entitlement read now (`snapshot` + `assetAccess`) | 402 / 403 | LOCAL (real Deno + PostgreSQL) |
| 7 | Per path: must be in the generated `PREMIUM_PATHS` allowlist (897) | not signed; reported as `missing`, same answer as an absent file | LOCAL |
| 8 | `createSignedUrl(assetKey(path), ttl)` in the fixed bucket (`PREMIUM_BUCKET` env or `ccu-premium`; never from the request) | `missing` if storage refuses | LOCAL against a fake store; real storage UNVERIFIED |

If nothing was signed: 404 `not_found` with the list of paths. A mixed batch returns the URLs it could sign plus `missing`.

Design properties to attack: a caller cannot choose the bucket or another person's folder (mutant M11); an unlisted but well-formed path is never sent to the signer (M4); signing before authorization is caught (M3); removing the entitlement check is caught (M1).

Not covered by this function: it does not know which of the 897 files a given account should see. Entitlement is all-or-nothing (paid/beta/running trial see everything premium).

## 2.2 Storage policy design

- `supabase/sql/ccu-premium-bucket.sql`: inserts bucket `ccu-premium`, `public = false`, `file_size_limit = 262144000` (250 MB; the largest premium file is about 14 MB), and **drops any policy on `storage.objects` whose text mentions `ccu-premium`**. It creates **no** policy for `anon` or `authenticated`. Only the service role (inside the Edge Function) can sign.
- Known limit: it cannot detect a generic policy that does not mention the bucket (for example `using (true)` or one covering all buckets). `supabase/sql/ccu-premium-bucket-verify.sql` is the read-only check (private flag, no public buckets, **all** policies on `storage.objects`, RLS on, table grants for `anon`/`authenticated`, object count). It has **never been run** against a real project.
- Signed URL: carries a token valid for the TTL for one object. Whether a signed URL can be used for another object, replayed after expiry, or cached by an edge: UNVERIFIED (staging).
- Evidence: bucket creation and policy-drop SQL **SIMULATED/LOCAL** (source and tests); effective access control of the real storage service **UNVERIFIED**.

## 2.3 Rate limiting

- `createAssetLimiter`: per account id, **fixed windows** in memory: 60 calls per minute and 1500 paths per 5 minutes. A refused call returns 429 with `Retry-After`; a call refused on the second limit still counted on the first. At most 5000 accounts tracked; when full it evicts the oldest entry.
- LOCAL: unit tests (limits, window reset, memory bound, per-account independence) and a real Deno test (61st call returns 429 before the database is touched; another account unaffected). Mutant M10 (limiter off) is caught.
- Limitations (all documented in the code): per function instance, so the real ceiling is instances x limit and a restart empties it; fixed windows allow up to 2x at a boundary; applied **after** authentication (every rejected call still costs a `getUser`; no pre-authentication or IP limit); cannot stop an entitled person saving the files; may be too tight or too loose for real page loads (a page that loads 150 files asks in about 8 batches; the limit was chosen by reasoning, not measurement). A platform-level limit in front of the function is recommended and **not implemented**.
- Horizontal scaling behaviour: **UNVERIFIED**.

## 2.4 Cache-control behaviour

| Response | Header(s) | Evidence |
|---|---|---|
| `get-asset-url` JSON, every status it builds | `Cache-Control: no-store`, `Vary: Origin` | LOCAL (code + tests) |
| Worker responses for premium addresses | `Cache-Control: no-store, max-age=0`, `Pragma: no-cache`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer` | LOCAL (real Chromium: nothing in browser cache or Cache API, g12) |
| Signed URL response from Supabase storage | Uploaded with request header `cache-control: private, max-age=0` (`premium-migrate.mjs`). Whether storage stores and returns it, and whether the edge honours or ignores it, is unknown | UNVERIFIED |
| Gateway link cache (worker memory) | min(30 s, max(5 s, expiresIn/2)); credentials 15 s | LOCAL |
| `ccu-gateway-sw.js` and `premium-manifest.json` on GitHub Pages | Normal Pages caching (about 10 minutes) | UNVERIFIED; affects how fast a worker or manifest change reaches browsers |
| Public copies after removal | Pages edge and browsers clear in about 10 minutes (GitHub-set) | UNVERIFIED |

`tests/sandbox/premium-live-check.mjs` now reports the signed response's `cache-control`, `age`, `cf-cache-status` and marks INCONCLUSIVE if the response looks cacheable. It has not been run against a real project.
