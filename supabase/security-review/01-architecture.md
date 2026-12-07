# 1. Architecture, trust boundary, authentication and delivery flows

Evidence legend: see `README.md`.

## 1.1 Architecture overview

- **Site:** static pages on GitHub Pages (custom domain `criticalcareuniverse.in`), repository `apoorvabeats-cyber/ards-interactive-simulator` (public).
- **Backend:** Supabase (Postgres, Auth, Storage, 20 Edge Functions in `supabase/functions/`; 18 have bundled single-file copies in `supabase/functions-bundled/`, and `admin-beta` and `delete-account` are already single-file).
- **Premium content:** 897 files that today are public static files. The design moves them into a **private** bucket `ccu-premium` and serves them through a gateway:
  1. a **service worker** answers browser requests for premium addresses,
  2. it asks **`get-asset-url`** for a short-lived **signed URL**,
  3. the server issues that URL only after it authenticates the caller, rate-limits, validates the path, checks the premium allowlist and reads the account's **current entitlement**,
  4. the worker fetches the signed URL (no credentials), and answers the page with `Cache-Control: no-store`.
- **Entitlement sources:** paid (Razorpay website, Google Play, App Store), beta approval, and the 15-minute trial (server-timed; a trial gets links only while running with a recent heartbeat).
- **Components not in scope here but adjacent:** payment functions and SQL (PR #59/#60, see file 07).

## 1.2 Trust-boundary diagram

```
 UNTRUSTED                                   |  TRUSTED (server-side enforcement)
                                             |
 Browser (user-controlled)                   |   Supabase Edge Function  get-asset-url
  - page scripts                             |     1 authenticate  (Auth getUser, verified e-mail)
  - service worker  ccu-gateway-sw.js  ----->|     2 count 1..20, body size cap
      (convenience layer, can be disabled,   |     3 rate limit per account (429)
       edited or bypassed by the user)       |     4 path syntax (ASSET_PATH_OK)
  - sessionStorage / caches                  |     5 entitlement read NOW from Postgres
                                             |     6 per path: premium allowlist -> sign
 Public site (GitHub Pages)                  |            |
  - everything on it is public to the world  |            v
  - TODAY: holds all 897 premium files       |   Private bucket  ccu-premium  (no browser policy)
    (this is the exposure)                   |     key = assetKey(path), unique, lower-case
                                             |            |
                                             |            v   signed URL, 60 s default (30-300)
 Anyone with a signed URL  <-----------------+------------+
   can read THAT object until it expires
```

Rules the design relies on:
- The browser side is never trusted. A bypassed or disabled worker simply obtains no links. In **strict** mode there is no public copy to fall back to; in **transition** mode there is, so transition mode offers no protection to a browser that skips the worker (LOCAL/SIMULATED, see `PREMIUM-TRUST-BOUNDARY.md` b02, b03, b06, b15).
- The server is the enforcement point. The bucket has no policy for `anon` or `authenticated`.
- A person with access can still save what they may see. This controls who may **obtain** a file; it is not DRM.

## 1.3 Authentication and entitlement flow

1. The page holds a Supabase session (`ccuAuth`). The worker asks an open page for the access token over a `MessageChannel` (cached 15 s).
2. `get-asset-url` (`_shared/server.ts` `serve()`): method must be POST; token validated by `db.auth.getUser` on every call (a user id or e-mail in the body is never used); unverified e-mail refused 403; body capped at 20,000 bytes. CORS fails closed (`ALLOWED_ORIGINS`; unknown origins get no CORS header).
3. `snapshot(caller)` reads the entitlement and trial row **at request time** (no server cache). `assetAccess()` (`_shared/assets.mjs`):
   - paid or beta: allowed; trial: allowed only if time remains and `trialLive` (started, running, recent heartbeat); else 402 `subscription_required` or 403 `trial_not_running`.
4. Only then are signed URLs created.

Evidence: entitlement outcomes (expired, cancelled-with-time-left, trial used up, beta revoked, paid) **LOCAL** (real Deno + PostgreSQL, `tests/runtime/bundle-exec.test.mjs`, `tests/db`). Behaviour against the real Supabase Auth service: **UNVERIFIED**.

## 1.4 Premium asset delivery flow

1. Page requests e.g. `/some/premium/file.glb`. The worker (decision logic in `critical-care-universe/auth/gateway-core.js`, run by `ccu-gateway-sw.js`) normalises the address (one decode; encoded slashes, backslashes, `..`, `//`, control characters refused), and checks it against `premium-manifest.json` (897 paths).
2. Not premium: passes through untouched. Premium: needs credentials from an open page; none -> navigation gets a 302 to the landing page, subresource gets 401.
3. Link requests are batched (15 ms window, up to 20 paths) into one `get-asset-url` call. Link cache: `min(30 s, max(5 s, expiresIn/2))`, never more than half a link's life.
4. Server answers: 402/403 pass through to the page; 404 -> **strict**: 404, never public; **transition**: falls through to the public copy; 429, 5xx, network failure -> 503 "try again" in **both** modes (never a public fallback).
5. Worker fetches the signed URL with `credentials: "omit"`, supports `Range`, sets its own MIME, `Cache-Control: no-store, max-age=0`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, and returns it.
6. `404.html` bootstraps the worker on first visit and retries once (sessionStorage guard; cannot loop). The app script is injected only after the page is controlled by the worker (`ccuGateway.controlled()`).

Evidence: worker logic and browser behaviour **LOCAL** (real Chromium, real worker) but against a **SIMULATED** server and storage; Safari, Firefox, iOS, Android **UNVERIFIED** (`PREMIUM-DEVICE-TEST-PLAN.md`); real signed URLs and real storage **UNVERIFIED**.
