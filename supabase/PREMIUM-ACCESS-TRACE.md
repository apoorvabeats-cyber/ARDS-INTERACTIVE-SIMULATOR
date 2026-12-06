# Premium content: access-control trace (Phase 2)

Path of a request: **User → Authentication → Entitlement → Page access → Asset request → Content delivery.**
"Today" = `main` and the unmerged PR #59/#60 stack. "With this branch" = `feature/ccu-premium-content-protection` once its migration steps have been run (not yet done).

| Link | Today | With this branch |
|---|---|---|
| Authentication | Supabase Auth, checked in the browser (`auth/gate.js`). | Unchanged, plus the signed-in session is handed to the gateway. |
| Entitlement | Server-side (`get-entitlement`, `_shared/assets.mjs::assetAccess`): paid > beta > trial > none; a trial counts only if started, running, heartbeat live and time left. | The same function decides every asset link, read at the moment of the request. |
| Page access | `guard.js` / JS redirect. **Hides the page; does not protect it.** The HTML is a plain public file. | The HTML does not exist on the public site; the gateway returns it only after the server approves. |
| Asset request | Any URL, by anyone. | Intercepted by the gateway for every address in `premium-manifest.json`. |
| Content delivery | GitHub Pages, public. 15 videos had an optional private copy, but the public copy remained. | Private bucket `ccu-premium`, 60-second signed links, `Cache-Control: no-store`. |

## Investigation items

| # | Question | Finding today | Gap closed by this branch? |
|---|---|---|---|
| 1 | Direct premium HTML URLs | 149 premium HTML files serve to anyone, e.g. `ABG_Photo_Interpreter_Simulator.html` (verified live, no login). | Locally yes (the gateway answers; the public file is removed in step 6). **Live: not yet.** |
| 2 | Direct JS modules | 172 premium scripts public, e.g. `shell/audio-policy.js` (verified live). 209 premium files are loaded dynamically and are not referenced from any HTML. | Same. |
| 3 | Videos and audio | 48 videos (181.7 MB), 58 audio. `shell/assets/cmd-intro.mp4` fetched anonymously. | Same; Range requests supported for streaming. |
| 4 | GLB / 3D | 89 models (138.9 MB). `assets/models/ARTLINE.glb` fetched anonymously. | Same. |
| 5 | GitHub raw and Pages URLs | The repository is public: `raw.githubusercontent.com`, `git clone` and Pages all serve every tracked file on every branch. | Removal from `main` closes Pages and raw-on-main. **Other branches and history stay public** (see PREMIUM-HISTORY-EXPOSURE.md). |
| 6 | CDN / browser caching | Pages edge cache, browser ~10 minutes (GitHub-set, not controllable from here). | New responses are `no-store`; the service worker keeps nothing. Old public copies fade from caches in about 10 minutes after removal; not verifiable from the build environment. |
| 7 | API and Supabase Storage | `get-asset-url` already checked entitlement before signing and took the bucket from a server secret, but links lived 5 minutes, one missing file failed the whole batch (404), names with spaces could not be signed, and only 15 videos were wired to it. The premium bucket is not known to exist in production. | TTL 30–300 s (default 60), per-path results, stricter path validation plus key encoding, every premium file routed through it by the gateway. Bucket private with no policies (SQL provided). **Whether the bucket exists in production is unknown.** |
| 8 | After subscription expiry | Server refuses new links (402); a link already issued still works for its TTL. | Residual window ≈ link cache (30 s) + TTL (60 s). An already-streaming download is not cut. |
| 9 | After cancellation (paid time remaining) | Entitlement stays paid until the period ends; the same rule applies to links. | Tested (`bundle-exec`: cancelled-with-time-remaining gets links; expired does not). |
| 10 | After beta revocation / trial end | Server refuses; same window as item 8. | Tested (beta approve then revoke, beta program closed, trial not started / not running / out of time). |

## What cannot be solved by any web design
Anyone entitled can save what they download. This is access control, not DRM. History exposure of already-published files is permanent unless history is rewritten, and even then forks and clones made earlier keep their copies.
