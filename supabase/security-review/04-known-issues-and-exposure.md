# 4. Known vulnerabilities, limitations, production exposure, Git history

Evidence legend: see `README.md`. Severity is the implementation team's own view and has not been challenged by anyone else.

## 4.1 Production exposure today (as of this package)

- **All 897 premium files (401.8 MiB, about 421 MB) are public on `main`** and fetchable without sign-in. Nothing has been migrated or removed. Every protection in this branch is inactive in production because the branch is not merged or deployed. (Source: `PREMIUM-EXPOSURE-AUDIT.md`, `inventory.csv`; the live fact itself is UNVERIFIED by this package because no live request was made in this phase.)
- **Git history:** the 897 files plus 42 files deleted earlier are in the public history (about 991 MiB pack, 1,213 commits when measured). `raw.githubusercontent.com` at old commits, other branches, tags, pull-request refs and forks keep them. Removing files from the tree does not change this. `PREMIUM-HISTORY-REMEDIATION.md` lists three options (accept, rewrite and force-push with GitHub Support purge, new private repository). **None has been run.** Anything already cloned or forked cannot be recalled.
- Treat the already-exposed content as published.

## 4.2 Open findings (none is closed by staging evidence)

| ID | Sev. | Finding | Evidence | Needed |
|---|---|---|---|---|
| H1 | High | 897 files public now | inventory (LOCAL list) | approved migration + strict + removal |
| H2 | High | **Transition mode is not protection**: no-worker, first-load, worker-disabled and direct requests get the public copy (b02, b03, b06, b15) | SIMULATED | never leave live in transition; strict only |
| H3 | High | Git history exposure is permanent for existing clones/forks | documented | owner decision |
| M-5 | Medium | Revocation window unproven; storage/CDN caching of signed responses unobserved | UNVERIFIED | staging measurement |
| M-6 | Medium | Real bucket and `storage.objects` policies unverified (verify SQL never run) | UNVERIFIED | staging |
| M-7 | Medium | Rate limiter per instance, fixed windows, post-authentication, parameters unmeasured; no platform limit | LOCAL (logic) / UNVERIFIED (scale) | platform limit; staging load test |
| L-2 | Low | Restored browser tab with no other open page goes to the landing page (fails closed) | SIMULATED | `404.html` return-URL work |
| L-3 | Low | Worker falls back to network if its manifest cannot be loaded (harmless in strict with no public copies) | LOCAL | confirm in review |
| L-4 | Low | `404.html` hard-codes `/ccu-gateway-sw.js` and scope `/` | source | sub-path hosting would break |
| L-5 | Low | Manifest and file names are public (reveal what exists, not contents) | by design | accept or obfuscate |
| L-6 | Low | Cache behaviour of signed responses unknown (see correction below) | UNVERIFIED | staging header check |
| L-7 | Low | No pre-authentication flood protection | documented | platform |
| L-8 | Low | Entitlement is all-or-nothing: any entitled account can obtain all 897 files, at up to the rate limit | design | accept; add per-account volume alerting |
| L-9 | Low | The repository holds two pairs of case-colliding file names | LOCAL | separate rename decision |
| L-10 | Low | `supabase/README-access.md` Part 5 said links last "5 minutes"; the code default is 60 s (clamped 30-300). **Corrected** in the C-1..C-5 correction round (the 15-video wording and the transition-mode fallback text in that paragraph were not changed) | doc review | corrected |
| L-11 | Medium (**mitigated in the follow-up commit**: the script is now a stub that exits with an error, the original is kept guarded in `scripts/legacy/`, the workflow is disabled in `.github/legacy-disabled/`, and `tests/access/premium-legacy-guard.test.mjs` fails if any of that is undone; mutants M14 and M15 caught) | Legacy `scripts/migrate-assets.mjs` and the manual workflow `.github/workflows/migrate-premium-assets.yml` existed at `63f285d`/`d11ec19`. The script uploads with the **raw path as key**, `x-upsert: true`, from the working tree, with no `--project-ref` safety check. For any path containing an upper-case letter or space this disagrees with the canonical keys the server now signs, and on a case-insensitive store it could overwrite a colliding file. Fine for the 15 all-lower-case videos only. | source review (LOCAL) | do not use it for the migration; neutralise or delete it in a separately approved change; use `premium-migrate.mjs` |
| P-1 | **High if misconfigured** | Razorpay test/live isolation is not enforced by the database or at runtime: a production project configured with test keys would accept test payments into the production ledger. See `09-razorpay-isolation-risk.md`. | source review (LOCAL); behaviour UNVERIFIED | reviewer decision; design change not implemented |
| L-12 | Info | The state of the **production** project (does bucket `ccu-premium` already exist? does it hold the 15 videos? which policies exist on `storage.objects`? which functions are deployed?) has **not been inspected**: no live access was used. The production bucket may already be in use by the older video mechanism. | UNVERIFIED | owner-run read-only checks (verify SQL) after approval |

Findings fixed on this branch (each with a caught mutant): server allowlist (M-1), per-account rate limit (M-2), case-safe canonical keys (M-3), first-visit race (M-4, already in base commit `4b3f486`), encoded-slash refusal (L-1).

## 4.3 Corrections to earlier reports (the earlier reports are kept unchanged)

- `PREMIUM-SELF-AUDIT.md` L-6 says objects are not uploaded with an explicit cache-control. Correction: `premium-migrate.mjs` sends `cache-control: private, max-age=0` with each upload. Whether storage honours it, and what the CDN does, is still UNVERIFIED, so the finding stands in weaker form.
- That report gave 238 repository-internal files; the inventory at `63f285d` says **251** (274 at `227c1a6`; the count changes whenever tracked files are added) because the audit added files (documents, tests, mapping). Premium (897) and public-required (57) are unchanged.
- The self-audit says the first-visit race was fixed on this branch; the fix (`ccuGateway.controlled()`) is already in base commit `4b3f486`.

## 4.4 Things deliberately not done

No upload, no deletion, no history rewrite, no production or live Supabase access, no merge, no deployment, no change to PR #59 or #60, no real customer data, no provider sandbox calls.
