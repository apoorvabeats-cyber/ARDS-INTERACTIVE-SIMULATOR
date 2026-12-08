# 5. Questions for the external security reviewer

For each question: what the team believes, where to look, evidence so far, and a suggested test. "Believes" is the implementation team's view, not a finding.

**Q1. Is the service-worker architecture safe when public copies are removed?**
Believes: yes in strict mode, because the worker is a convenience and the enforcement is server-side; a bypassed worker obtains no links and no public copy exists. Look: `ccu-gateway-sw.js`, `auth/gateway-core.js`, `auth/gateway.js`, `404.html`, `PREMIUM-TRUST-BOUNDARY.md`. Evidence: SIMULATED (b01-b15 in real Chromium, fake server). Test: on staging in strict mode, try with no worker, disabled workers, stale worker, narrow-scope worker, private window, cleared data, on iOS Safari and Android Chrome. Also review worker update/rollback risk and whether an attacker-controlled page on the same origin can talk to the worker's credential channel.

**Q2. Can direct navigation bypass authorization?**
Believes: no in strict mode; yes in transition mode. Look: `resolve()`/`normalize()` in `gateway-core.js`, address forms (`dir/`, extensionless, `index.html`), GitHub Pages behaviours (trailing slash redirects, case, `.html` stripping, `404.html` handling). Evidence: LOCAL (unit/fuzz) + SIMULATED. Test: enumerate address variants against the real Pages host after removal; check every premium path returns 404 or sign-in without a session, including HEAD, Range, `?query`, `#fragment`, `//`, `%2e`, `%2F`, case variants.

**Q3. Is the private bucket correctly protected?**
Believes: private, no browser policy, no listing. Look: `sql/ccu-premium-bucket.sql`, `ccu-premium-bucket-verify.sql`. Evidence: UNVERIFIED (never run). Test: run the verify SQL; with an anon key and with an ordinary user token try list, download, upload, delete, public URL form, and `storage.objects` selects; test any other policies already in the project.

**Q4. Can signed URLs be replayed or manipulated?**
Believes: a URL is bound to one object and expires (60 s default). Look: `assetTtl`, `createSignedUrl` use, the key scheme. Evidence: LOCAL against a fake store that models expiry; real expiry UNVERIFIED. Test: replay after expiry; change the object name or token; use from another IP/origin; use after the account loses access (expected: works until expiry).

**Q5. Is the rate limiter sufficient for horizontally scaled Edge Functions?**
Believes: no, it is only a per-instance brake; a platform limit is needed. Look: `_shared/ratelimit.mjs`, placement in `index.ts`. Evidence: LOCAL logic only. Test: load test through the real gateway with several concurrent clients; observe instance count and effective ceiling; check cold-start resets; evaluate fixed-window burst and key-eviction behaviour; recommend a platform or database-backed limit and pre-auth IP limit.

**Q6. Can CDN or browser caching extend unauthorized access?**
Believes: worker and JSON responses are `no-store`; storage/CDN behaviour for signed URLs is unknown. Look: headers in `02-server-storage-ratelimit-cache.md`, `tests/sandbox/premium-live-check.mjs`. Evidence: LOCAL for our own headers; UNVERIFIED for storage/CDN. Test: fetch a signed URL twice, from different locations, after expiry, with `If-None-Match`, `Range`; record `cache-control`, `age`, `cf-cache-status`; check intermediate caches and the iOS/Android HTTP caches.

**Q7. What is the actual revocation window?**
Believes: about one link lifetime (60 s default, 300 s maximum), plus in-flight transfers. Look: `PREMIUM-REVOCATION-WINDOW.md`. Evidence: UNVERIFIED, no measurement. Test: the protocol in that document, including a long video held open.

**Q8. Are canonical keys collision-free?**
Believes: yes (no upper-case letters in a key; reversible). Look: `assetKey`, `assetPathOf`, `scripts/premium-keys.mjs`, `premium/KEY-MAPPING.csv`. Evidence: LOCAL (all 897, fuzz, fake case-insensitive store). Test: round trip every path and a large random set; check how real storage treats `!`, `.`, spaces-as-`!20`, and key length; confirm the two case-colliding pairs upload and read back distinct bytes.

**Q9. Can another user access an asset using a manipulated path?**
Believes: no. There are no per-user folders; every entitled user may fetch every premium file, and only listed paths are signed. Look: `ASSET_PATH_OK`, `PREMIUM_PATHS`, `assetKey`. Evidence: LOCAL. Test: fuzz traversal, encodings, Unicode normalisation, case, trailing dots/spaces, very long paths, JSON type confusion (arrays, objects, numbers, duplicate keys), `paths` plus `path` together. Question for the reviewer: is "all-or-nothing entitlement" acceptable, or must individual files be gated?

**Q10. Are authorization responses safe against caching?**
Believes: yes, `no-store` plus `Vary: Origin`. Look: `server.ts` `json()`, the worker's `deny()` and 302 handling. Evidence: LOCAL. Test: inspect every status (401, 402, 403, 404, 429, 5xx, 302 to the landing page, OPTIONS 204) from the real stack for cache headers; check that a cached 302 or 401 cannot lock out a valid user or serve one user's response to another.

**Q11. Does the server-side allowlist cover every premium resource?**
Believes: yes by construction, from the same inventory; a drift test fails if the three lists differ. Look: `policy.json` (deny by default), `scripts/premium-inventory.mjs`, `premium-manifest.mjs`, `_shared/premium-paths.mjs`. Evidence: LOCAL. Test: independently classify the repository tree; look for resources fetched at runtime by computed URLs, dynamic imports, service-worker scope gaps, files referenced only by premium code but classified public (57 public-required files), files under `repoInternal` globs that may in fact be deployed and public if Pages serves the repository root (unverified) (`**/*.md`, `**/*.py`, `tests/**`, `scripts/**`, `supabase/**` are served by Pages today and contain design information).

**Q12. Can the app leak premium content through HTML, JS, source maps or manifests?**
Believes: premium pages and scripts move into the bucket in strict mode; public files are 57. Look: public-required list in `inventory.csv`, `premium-manifest.json`, `protected-assets.json`, `index.html`, `startup.js`, the landing page prefetches. Evidence: LOCAL (static classification); runtime leak paths UNVERIFIED. Test: crawl the staging site as an anonymous user and as an unentitled user; grep every public file for premium paths, inline data, base64 payloads, source maps, `sw` precache lists, error pages, `sitemap`, analytics beacons; check that premium-page titles/metadata in public files reveal nothing sensitive.

## Additional questions the team has no answer to

- Does Supabase's `getUser` reject tokens of deleted or banned accounts immediately?
- Do 429 and 503 from `get-asset-url` cause user-visible lock-ups on slow mobile networks (the worker answers 503 and does not fall back)?
- Is there any way for an unauthenticated visitor to trigger the worker's credential request and learn whether a session exists in another tab?
- Should the premium bucket be split (images vs video) so a policy mistake has a smaller blast radius?
