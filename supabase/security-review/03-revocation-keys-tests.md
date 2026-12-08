# 3. Revocation window, canonical keys, mutation tests, regression results

Evidence legend: see `README.md`.

## 3.1 Revocation window (details: `PREMIUM-REVOCATION-WINDOW.md`)

**Status: UNVERIFIED. Do not quote a guarantee.**
- Entitlement is read fresh on every `get-asset-url` call, so a **new link request** after access ends is refused immediately (LOCAL: expired, cancelled-with-time-left, trial used up, beta revoked).
- A link already issued works until it expires: **60 s by default, clamped to 30-300 s** by `PREMIUM_URL_TTL` (LOCAL, clamp tested). The worker never caches a link longer than half its life or 30 s, so the cache overlaps the link life; it does not add to it.
- Design estimate for a **new request**: about one link lifetime plus latency, roughly **60 s** with defaults, **up to about 300 s** if configured to the maximum. The earlier "about 90 seconds" figure (30 s cache + 60 s link) is a conservative sum, not an observed number.
- Not bounded: transfers already in progress, saved or recorded copies, storage/CDN caching of signed responses, and any account whose Auth token remains valid (the entitlement is re-read, so the token does not extend access, but `getUser` behaviour for deleted or banned accounts is UNVERIFIED).
- **Transition mode:** revocation is meaningless for any file whose public copy exists.
- Measurement protocol is in the revocation document. No measurement exists.

## 3.2 Canonical asset-key mapping (details: `PREMIUM-KEY-MAPPING.md`, `premium/KEY-MAPPING.csv`)

- Rule (`assetKey`): lower-case letters, digits and `/ _ . -` unchanged; an upper-case letter becomes `!!` + lower-case letter; any other allowed character (a space) becomes `!` + two hex digits; non-ASCII throws. `!` itself is not a legal path character, so `!!` cannot appear by accident. Reversible by `assetPathOf`.
- Result for the 897 premium paths: 782 keys equal the path, 115 differ; no key contains an upper-case letter, so **no two keys collide even on a case-insensitive store** (round trip and uniqueness verified for all files by `scripts/premium-keys.mjs --check`, LOCAL).
- Case-colliding repository paths: `Cardiac_Rhythm_Decision_Simulator_V2.html` / `..._v2.html` and `..._V3.html` / `..._v3.html`. Keys are distinct. On a case-insensitive checkout only one of each pair exists on disk, so upload and removal read bytes from git objects (`git cat-file blob :<path>`) for those names (LOCAL + SIMULATED fake case-insensitive store, mutant M9 caught). The repository still contains both names; they were **not** renamed or deleted.
- The 15 videos from the earlier protected-asset mechanism have all-lower-case paths; their keys are unchanged.
- Found on staging (run 48002072604): Supabase storage rejects `~` in object names (HTTP 400), so the escape was changed to `!`. Not yet verified: that `!` is accepted (the next staging upload will show) and how storage normalises keys.

## 3.3 Mutation-test results (`PREMIUM-MUTATION-RESULTS.md`, runner `tests/security/mutation-runner.mjs`)

**Current result: 20 deliberate defects, 20 caught, 0 survived** (LOCAL/SIMULATED as per group), one full run on commit `e2bc9b0`. **Historical:** the first run had 18 defects (M1-M13 and variants): 18 caught, 0 survived, recorded at commit `54827c7` (an ancestor of `63f285d`; application code identical between the two). M14 and M15 (legacy-uploader guard) were added later, in commit `8cd0099`, which is after `63f285d` and before `e2bc9b0`. Each defect made tests that pass on the real code fail; each mutation was reverted with `git checkout` and the tree checked clean. Covered: entitlement check removed (M1); service worker bypassed or inert (M2, M2b); signing before authorization (M3); server and gateway manifest checks removed (M4, M4b); link lifetime ceiling and default raised (M5, M5b); path validation removed or weakened (M6, M6b); public fallback in strict mode or after server failure (M7, M7b); case-sensitive keys (M8); upload from working tree (M9); rate limiter off (M10); caller-chosen bucket (M11); encoded slash accepted (M12); anonymous allowed (M13); the legacy uploader guard removed (M14); the retired command at the old path succeeds again (M15).

Limits of mutation testing here: mutants are hand-picked, a surviving behaviour not on the list is invisible, and some mutants also trip generated-file drift checks (each also fails behavioural tests; the report lists which).

## 3.4 Regression results at commit 63f285d (run 2026-12-06; HISTORICAL, superseded by the full rerun on `e2bc9b0` in `START-HERE.md` section 4)

| Suite | Result | Label |
|---|---|---|
| Node (shared, access, shell, universe) | 400 / 400 | LOCAL |
| Database (real PostgreSQL, `tests/db`) | 201 / 201 | LOCAL |
| Edge function bundles executed under real Deno 2.1.4 and 2.9.6 against PostgreSQL | 98 / 98 | LOCAL |
| Apple Deno build | 23 / 23 | LOCAL |
| Gateway browser (real Chromium + real service worker, fake server) | 17 / 17 | SIMULATED server |
| Boundary browser, STRICT vs TRANSITION | 15 / 15 | SIMULATED server |
| Admin UI browser | 26 / 26 | SIMULATED |
| Access browser | 43 / 43 | SIMULATED |
| `tsc`, bundle `--check`, inventory/manifest/key-mapping `--check` | clean | LOCAL |

STAGING-VERIFIED results: **none**. Provider sandbox integrations (Razorpay test mode, Apple Sandbox, Google licence testers): **not run**.
