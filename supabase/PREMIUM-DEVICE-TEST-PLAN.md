# Premium content: real-device test plan

**Nothing in this plan has been executed.** Automated results (real Chromium on Linux with a real service worker against a fake server) are listed separately so they are not mistaken for device results. Run this against **staging**, with test accounts only, strict mode, and the private bucket populated.

## What the automated tests already cover (Chromium/Linux only, fake server and storage)

`gateway-browser.py` (17) and `gateway-boundary-browser.py` (15) cover anonymous direct URLs, no-entitlement, 402/403, sign-out, expired session, worker update, narrow-scope worker repaired by the 404 bootstrap, one-retry guard, service workers disabled, unregistered worker, cleared site data, restored tab, and Range responses. They are **not** evidence for Safari, Firefox, iOS, Android or a real network.

## Matrix (mark each cell Pass / Fail / Not run, with the date and device)

Browsers: **iPhone Safari**, **Android Chrome**, **desktop Chrome**, **desktop Safari**, **Firefox**.

| Step | Do this | Expected (strict mode) |
|---|---|---|
| 1 First visit | Fresh profile/private tab, open a premium page URL directly | Landing/sign-in. No simulator content. Never a flash of the page |
| 2 Sign in | Sign in with a test account that has **no** entitlement | Taken to the app/plan page; premium files return nothing |
| 3 Entitlement activation | Grant access (trial/beta/paid test); reload | Pages and images load; no second sign-in needed |
| 4 Direct file URL | Paste an image/video/model URL into the address bar, signed in with access, then signed out | With access: file shows. Signed out: sign-in, never the file |
| 5 First load after install | Open an app page the very first time (no worker yet) | Works after one automatic reload at most; no loop |
| 6 Logout | Sign out in tab A; reload tab B | Tab B loses access within the revocation window; navigation goes to sign-in |
| 7 Expiry | Wait past the link lifetime on a long page/video | Fresh link fetched silently; if access ended, refusal |
| 8 Revocation | Cancel/expire the test account while a page is open | New files refused within the measured window (record the seconds) |
| 9 Service-worker update | Deploy a changed worker to staging; reload twice | New worker active; rules unchanged |
| 10 Video seeking | Play a premium video; scrub forwards/backwards, pause 2 minutes, resume | Seeks work (Range); resume after link expiry works or re-asks; no public URL appears in the network panel |
| 11 Offline / bad network | Airplane mode mid-session, then back | Failure shown as "try again", never a public copy |
| 12 Restored tab | Quit the browser with a premium page open; reopen | Page reloads through the check (an unauthenticated restored tab goes to sign-in, known) |
| 13 Disabled/blocked worker | Private mode or "block site data" | No premium bytes; clear message |
| 14 Original public URLs | Request an old direct URL to a premium file | 404 in strict mode (record if it still serves) |

iPhone-specific: Low Power Mode, Safari "Prevent cross-site tracking", background tab for 10+ minutes (worker eviction), Add to Home Screen mode, and iOS version. Android-specific: data saver, background kill and reopen.

## What to record

Device, OS and browser version, build/commit, mode (strict), time, screenshot, and for steps 7, 8 and 10 the exact timings. Any Fail goes into the self-audit findings with a reproduction.

Evidence class: **Requires staging. Requires independent human review.**
