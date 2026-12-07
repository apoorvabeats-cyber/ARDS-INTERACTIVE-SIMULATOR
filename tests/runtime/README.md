# Apple verification in the Deno runtime

Supabase Edge Functions run on Deno. This folder runs the **production** Apple verification modules (`supabase/functions/_shared/applejws.mjs`, `applepure.mjs`, `appleapi.mjs`, `storeio.ts`) under a real Deno binary, against real `openssl` OCSP responders and test certificate chains. Only the npm registry and `127.0.0.1` are used.

```
cd tests/runtime && npm install
node run-apple-deno.mjs                      # Deno 2.1.4 from node_modules (the version Supabase hosted functions are compatible with)
DENO=/path/to/deno node run-apple-deno.mjs   # a specific Deno
OFFICIAL_MAY_FAIL=1 ...                      # tolerate the official-library run failing (expected on Deno 2.1.4, see below)
APPLE_BACKENDS=pure,auto ...                 # choose which backends to run (default: auto,pure,official)
```

## Findings (measured, not assumed)

| Runtime | Official Apple library | Pure-JS verifier | What the function uses |
|---|---|---|---|
| Deno 2.9.6 | all 15 tests pass | all 15 pass | official |
| Deno 2.1.4 (the version Supabase's hosted Edge Runtime is compatible with) | **fails every verification**: `node:crypto` `X509Certificate` has no `raw`, `toString`, `verify`, `infoAccess`, `checkIssued` there, so the library fails closed on every call | all 15 pass | pure-JS (chosen automatically) |

Because of the second row, `storeio.ts` probes the runtime at start-up (`chooseAppleLib` in `applejws.mjs`): it uses Apple's official library when the probe shows the runtime can run it, and otherwise the pure-JS implementation in `applepure.mjs` (jsrsasign for parsing, WebCrypto for signatures, `fetch` for OCSP). If neither can run, every Apple call answers "not configured" (HTTP 503) and nothing is verified or granted. The function logs `apple verification backend: official|pure` once per cold start.

The pure-JS verifier makes the same decisions as the official library: `tests/db/apple-differential.test.mjs` runs both over valid data, wrong app/environment, wrong chains, expiry, and 500 single-character mutations of a valid signed value, and requires the same accept/reject decision every time (and the same error code, except that a damaged certificate may be reported as `bad_certificate` or `signature_or_chain_invalid`). `tests/db/apple-verification.test.mjs` also passes unchanged with `APPLE_LIB=pure`.

Not supported by either implementation, on purpose: Xcode / LocalTesting data (it is not signed by Apple).

## What this proves, and what it does not

Proved here: the modules load and run under Deno (with `npm:` imports, `Deno.env`, `node:crypto`); the pinned Apple Root CA G3 parses and matches its published SHA-256 fingerprint; chain, pinning, signature, bundle id, app id and environment checks; revocation: a revoked leaf, a revoked intermediate, an "unknown" certificate, an unreachable responder, HTTP 500 and garbage answers (unreachable and HTTP errors are retryable and never treated as valid); the real `storeio.ts` wiring builds the verifier and refuses forged data.

**Not** proved here (needs the internet / accounts): Apple's real certificates, Apple's real OCSP responder, Supabase's own hosted runtime build (this uses a local Deno binary), real Sandbox notifications. Use `tests/sandbox/apple-live-readonly.mjs` and step P5 of `supabase/SANDBOX-TEST-MATRIX.md`.

## The deployed bundles, executed (`bundle-exec.test.mjs`)

`run-apple-deno.mjs` runs the shared modules. `bundle-exec.test.mjs` runs the **generated single-file bundles that are actually deployed** (`supabase/functions-bundled/{payment-webhook,verify-apple-transaction,apple-notifications,verify-google-purchase,google-play-notifications}.ts`) under real Deno, unchanged, with:

* the **real migrated PostgreSQL** behind a small Supabase look-alike (`bundle-world.mjs`: table calls, `rpc`, user lookups), so the real SQL functions run;
* **fake providers** (Razorpay, Google Play API, Google token endpoints, App Store Server API) that can time out, drop the connection, answer 401/403/404/429/5xx or non-JSON;
* `bundle-host.ts`, which only (a) redirects the provider hostnames to the fake, refusing every other outbound host, and (b) pins `Deno.serve` to a local port.

```
cd tests/runtime && chmod -R a+rX ../..
DENO_CACHE_ROOT=/tmp/denodirs DENOS=2.1.4=/path/deno-2.1.4,2.9.6=/path/deno-2.9.6 \
  runuser -u <non-root user> -- node --test --test-force-exit bundle-exec.test.mjs     # PostgreSQL will not run as root
```

`DENO_CACHE_ROOT` must be writable by that user (each Deno version gets its own npm cache; the first run downloads the npm packages, so set `DENO_CERT` if you are behind a proxy). 23 scenarios per Deno version cover: signature and replay handling, a provider timeout / 401 / 503 / network error leaving nothing granted and the retry applying exactly once, six simultaneous deliveries of one event applied once, Apple 404 vs 5xx vs 429 vs 401 vs timeout vs malformed answers, data signed by a root other than Apple's refused, a production deployment never contacting Apple's sandbox host, a Google licence-tester purchase refused, and a scan of everything the bundles printed for any generated key, token, purchase token, bearer token or e-mail address.

What it cannot show: Apple's real root (the bundle pins it, so well-formed data from a test root is *refused*, which is what is asserted), real provider behaviour, or Supabase's hosted runtime build. Apple *acceptance* paths run in `run-apple-deno.mjs`, which injects a test root.
