# Premium content: how long after access ends can a file still be fetched? (implementation-team self-audit)

**Status: analysis of the design, read from source and exercised only against fakes. NOT proven end to end. Requires staging.**
Do not quote "90 seconds" to anyone as a guarantee. It is a conservative design estimate for the *new-request* path only, and several parts of the real delivery path have not been observed.

## The delivery path, and where time can hide

| # | Stage | What decides how long it lasts | Value in this design | Evidence |
|---|---|---|---|---|
| 1 | Entitlement check in `get-asset-url` | Read fresh from the database on every call; no server-side cache | 0 s (a call after the change is refused with 402/403) | Locally verified (real Deno + PostgreSQL: expired, cancelled-with-time-left, trial-used-up, beta-revoked) |
| 2 | Caller's sign-in token | `db.auth.getUser` asks the auth server; a signed-out or deleted account is refused. Token lifetime (Supabase default is long) does not extend access because the entitlement is re-read | Not measured | Documented but not tested; requires staging |
| 3 | Gateway credential cache (service worker asks an open page) | `CREDS_MS` | 15 s; only affects *getting* links | Locally verified (source and browser tests) |
| 4 | Gateway link cache | `min(30 s, max(5 s, expiresIn × 0.5))`, so never more than half a link's life and never more than 30 s | 30 s at the default 60 s link | Locally verified (invariant test in `premium-hardening.test.mjs`) |
| 5 | Signed-URL lifetime | `PREMIUM_URL_TTL`, clamped to 30–300 s | **60 s default; 300 s if someone configures the maximum** | Locally verified (clamp test) |
| 6 | Storage / CDN behaviour on a signed URL | Whether the platform caches the signed response or honours expiry exactly | **Unknown** | Requires staging (`premium-live-check.mjs` now reports cache headers as INCONCLUSIVE if cacheable) |
| 7 | A response already streaming | The server keeps sending until the transfer ends | Not bounded by TTL | Documented but not tested |
| 8 | A file the person already saved or screen-recorded | Nothing | Unbounded | Cannot be solved by any web design |

## Calculation (new requests through the gateway)

- A link is minted at time *t* with life *L* = 60 s. The gateway can reuse it for at most `min(30 s, L/2)` = 30 s, always inside the link's life. So the last *new* fetch begins at most *L* after the last mint, and the last mint happens before access ended.
- Upper bound for a *new* fetch after access ends: **about L + network latency ≈ 60 s with default settings, up to ≈ 300 s if the ceiling is configured.**
- The earlier figure "cache 30 s + link 60 s ≈ 90 s" adds the two as if they were sequential. They overlap (the cache never outlives the link), so 90 s is conservative, not exact. It stays the number to quote only as "design estimate, unverified".
- Setting `PREMIUM_URL_TTL` to 300 changes the answer to about five minutes. The setting is allowed, so any approval of the window must name the configured value.

## What the bound does NOT cover (each is a way access outlasts 60–90 s)

1. **Range requests on one link.** A video player seeking inside one link keeps using it until the link expires, then needs a fresh one (the gateway asks again and is refused if access ended).
2. **A transfer already in progress** when access ends (item 7).
3. **Downloaded or saved copies**, screen recording, a copy handed to someone else. Nothing a website does removes these.
4. **Platform caching of signed responses** (item 6) could serve a stored copy after the link expires. Not observed either way.
5. **Pages already in memory.** A page that has loaded all it needs keeps working until it needs another file.
6. **Transition mode.** The public copies of the 897 files stay readable by anyone, signed in or not, until they are removed. In that mode revocation has no meaning for those files at all.

## Measurement to run in staging (nothing has been measured)

1. Grant a test account access; fetch a file; record the signed URL.
2. Revoke the account (cancel / expire / beta off). Start a timer.
3. Every 5 s: ask `get-asset-url` for a new link (expect 402/403 immediately) and replay the **old** URL (record the moment storage first refuses it).
4. Repeat with a large file and a video held open mid-stream; record whether the stream is cut at link expiry.
5. Repeat the old-URL replay with `curl -i` and record `cache-control`, `age`, `cf-cache-status` or equivalent.
6. Write the measured numbers here and replace the estimate. Until then the claim is "designed to be roughly one minute, unverified".

Evidence class: **Documented but not tested / Requires staging.**
