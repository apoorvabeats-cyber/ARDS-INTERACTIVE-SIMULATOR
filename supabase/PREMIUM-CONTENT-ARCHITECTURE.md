# Premium content gateway: target architecture (Phase 3)

## Principle
A login screen or redirect does not protect a file that is also a public URL. So premium files (HTML pages, scripts, styles, JSON, images, audio, video, GLB models) are **not on the public site at all**. They live in a private Supabase Storage bucket and reach a browser only through a gateway that asks the server, for each file, whether the account is entitled *right now*.

Moving assets to a private bucket does not protect the HTML pages by itself: the pages are themselves premium files and move too. They are not left behind to be "protected by a script".

```
browser ── GET /neuro/x.html ──► service worker (ccu-gateway-sw.js, scope /)
                                   │ address in premium-manifest.json?  no → network (public pages unchanged)
                                   │ yes: ask an open page for the session (MessageChannel)
                                   ▼
                     get-asset-url (Edge Function, service role stays on the server)
                       snapshot(): current entitlement → assetAccess()   [paid > beta > trial > none]
                       refuses 401/402/403 BEFORE signing; else createSignedUrl(key, 30–300 s)
                                   ▼
                     private bucket ccu-premium  ◄── signed URL, one object, short expiry
                                   │
service worker returns the bytes with the right MIME, Cache-Control: no-store, nosniff, Range support
```

## Components
- **`ccu-gateway-sw.js` + `auth/gateway-core.js`** (site root, scope `/`). Intercepts same-origin GET/HEAD for manifest addresses only. Anonymous navigation → 302 to the landing page; anonymous subresource → 401; 402/403 passed through (navigation → 302); server error or network failure → 503, never a public fallback. Stores nothing (no Cache API, no web storage). Batches link requests (15 ms window, 20 paths) and reuses a link for at most 30 s. Sign-out clears it.
- **`404.html`** (site root). A deep link to a premium page is a 404 on the public site; GitHub Pages serves `404.html`, which installs the gateway and retries once. No simulator HTML needed editing.
- **`get-asset-url`**. Path validated (`ASSET_PATH_OK`), bucket fixed server-side, key derived by `assetKey`, entitlement read at request time, per-path results (`urls`, `missing`).
- **`supabase/sql/ccu-premium-bucket.sql`**. Private bucket, no policy for anon or authenticated users; no browser can list or read it.
- **Policy** (`supabase/premium/policy.json`). Deny by default: everything deployed is premium unless a rule marks it `public-required` (landing, login, legal, brand, the gateway, and what those pages statically load) or `repo-internal` (docs, tests, scripts, server source).
- **Public pages stay public**: landing, login, privacy and legal, brand, and the six-tab shell's entry is gated by the existing login. Nothing in the simulators was edited.

## Properties and limits
- Priority paid > beta > trial > none is the existing `assetAccess` function, unchanged.
- No service-role key is in browser code (tested). The client never decides access; the server does on every link.
- **Revocation latency** ≈ 30 s link cache + 60 s link lifetime. A response already streaming is not cut.
- **Modes**: `transition` (a file not yet in the bucket falls back to its public copy, so a half-finished migration breaks nothing) and `strict` (never public). Only `premium-remove-public-copies.mjs` switches to strict, after verification.
- **Not DRM**: an entitled user can keep what they download.
- **Browser support** relies on service workers. Without one, premium pages do not open (fail closed). iOS Safari and Android Chrome behaviour, and long video seeking, must be verified live.
- **Case-colliding filenames** (`..._V2.html` vs `..._v2.html`, `V3`/`v3`) work in the bucket (keys are case-sensitive) but break a checkout on macOS or Windows. Hygiene issue; rename later.
- **File names stay visible.** `premium-manifest.json` must be public so the gateway can recognise addresses, and the repository itself is public, so the *names* and sizes of premium files are visible to anyone. Contents are not. Hashing the names would not help while the repository is public.
