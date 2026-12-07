# Premium content: trust boundaries, transition mode vs strict mode (implementation-team self-audit)

## The two modes

- **Strict** (`premium-manifest.json` mode `strict`): a premium address is served only by the gateway after a server check. A premium file has **no public copy**; if the server or storage does not have it the answer is 404, never a public fallback.
- **Transition** (current default, mode `transition`): the gateway still works, but a premium file that storage reports as missing (404) falls through to the **public copy still on the site**. Intended only for the migration window.

**In transition mode the 897 premium files are not protected.** Anyone, with no account and no service worker, can fetch the public copy directly. The gateway only adds a check for browsers that happen to have it installed. A local pass does not mean the 897 public files are protected: they stay exposed until a separately approved migration is completed and verified.

## Where the trust boundary actually is

| Layer | Trusted? | Why |
|---|---|---|
| The browser and everything in it (service worker, page scripts, sessionStorage, caches) | **No.** It is a convenience layer | A user can disable or bypass a worker, edit scripts, or call the server directly. The worker keeps honest browsers honest and removes the public URL; it cannot be the control |
| `get-asset-url` (server) | **Yes: the enforcement point** | Authenticates, rate-limits, validates path, checks the manifest allowlist and the entitlement, and only then asks storage to sign |
| Private bucket + signed URL | **Yes** (needs staging proof) | Without a link the object is not readable; the link is short-lived and bound to one object |
| Public site (GitHub Pages) | **No** | Anything left there is public to the world and to history |

So the worker bypass is not an attack on the control: a bypassed worker simply has no links, and in strict mode the public copy does not exist. The mutation runner (M2/M2b) shows the worker tests notice a bypass; M1/M3/M4/M6 show the server tests notice a weakened server.

## Scenarios (automated in `tests/access/gateway-boundary-browser.py`, real Chromium + real worker + fake server/storage)

| # | Scenario | Strict | Transition | Evidence |
|---|---|---|---|---|
| b01 | First visit, direct premium URL, no account | Never shows the page; goes to sign-in | n/a | Simulated (fake server) in real Chromium |
| b02 | Same, transition | n/a | **Public copy is served to an anonymous browser: NOT protected** | Simulated |
| b03 | Page not controlled by the worker (first load) | No bytes | **Public copy served** | Simulated |
| b04 | New tab | Controlled, checked again | same | Simulated |
| b05 | Private window, no session | Nothing | n/a | Simulated |
| b06 | Service workers disabled | Nothing | **Public copy served** | Simulated |
| b07 | Worker unregistered, then reload | No bytes (404 bootstrap re-registers once) | n/a | Simulated |
| b08 | Site data cleared | Session and worker gone, nothing served | n/a | Simulated |
| b09 | Browser restart / restored tab | No content without a new server check; **a restored tab with no other open page is sent to the landing page** (fails closed; usability finding) | n/a | Simulated |
| b10 | Expired authentication session | No new links; navigation to sign-in | same | Simulated |
| b11 | Sign-out during a session | Access ends immediately for files and pages | same | Simulated |
| b12 | Worker update | New worker enforces the same rules | same | Simulated (script override stands in for a deploy) |
| b13 | Worker registered with a narrower scope | Opens nothing; 404 bootstrap repairs | same | Simulated |
| b14 | 404 bootstrap loop | One retry, cannot loop | same | Simulated |
| b15 | Original public URLs | 404 | **Served without sign-in** | Simulated |
| s1 | Server called directly with no worker | 401; entitlement checked; only listed files signed | same | **Locally verified**: real Deno + PostgreSQL (`bundle-exec.test.mjs`) |
| s2 | Authorization before signing | No signing call is made for an unentitled or unlisted request | same | Locally verified (mutants M1, M3, M4) |

## Findings that come out of this (also in the self-audit)

1. **Transition mode is not protection** (b02, b03, b06, b15). It must not be deployed as if it were. Strict plus removal of public copies is the only protected state.
2. **First-visit race** between the gate script and the worker (a premium script 404'd before the worker controlled the page) — fixed on this branch (`ccuGateway.controlled()`, present since base commit `4b3f486`); confirmed again by the boundary tests.
3. **Restored tab bounces to the landing page** (b09): fails closed but is a usability issue. Recommendation: let `404.html` load the access libraries or remember the return URL.
4. **The worker fails open to the network if its manifest cannot be loaded.** Harmless in strict mode with no public copies; in transition mode it returns the public copy.
5. `404.html` hard-codes `/ccu-gateway-sw.js` and scope `/`. Hosting under a subpath would break it.
6. The manifest and file names are publicly readable (they reveal what exists, not the contents).

## What this section does not prove

All browser scenarios ran in Chromium on Linux against a fake server and fake storage. They are **Simulated**. Safari, Firefox, iOS and Android, real signed URLs, real CDN behaviour and real bucket policies are **Requires staging** (see `PREMIUM-DEVICE-TEST-PLAN.md` and `PREMIUM-LIVE-VERIFICATION.md`).
