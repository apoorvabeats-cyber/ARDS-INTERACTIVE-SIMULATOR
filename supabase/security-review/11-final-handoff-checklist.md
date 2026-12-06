# 11. Final handoff checklist (external security review)

Written by the implementation team. Nothing here is independent. Status as of the commit that contains this file.

## A. Done (documents and local checks only)

- [x] Code under review frozen at `63f285d`; unchanged since (verified: no difference in `supabase/functions`, `supabase/functions-bundled`, `supabase/sql`, `critical-care-universe`, `ccu-gateway-sw.js`, `404.html`, `index.html`).
- [x] Reviewer package in `supabase/security-review/` (files 01-16, brief A, brief B; the audit record is file 17).
- [x] Legacy raw-key upload tools retired: `scripts/migrate-assets.mjs` is a stub that exits with an error; original kept guarded in `scripts/legacy/migrate-assets.legacy.mjs`; the old manual workflow is disabled under `.github/legacy-disabled/` (history preserved with `git mv`); `tests/access/premium-legacy-guard.test.mjs` (7 tests) fails if any of it is undone; mutants M14 and M15 caught.
- [x] Razorpay isolation risk documented with scenarios R1-R7 and a recommended design (not implemented): `09-razorpay-isolation-risk.md`.
- [x] Two reviewer briefs: web/cloud (A) and payments (B), with exact commits and reproduction steps.
- [x] Owner decisions D1, D2, D3 and D4 recorded as **PENDING**: `10-owner-decisions-pending.md`.
- [x] Reviewer invitation drafts (not sent), selection and access checklists, and two report templates prepared: `12`, `13`, `14`, `15`. No reviewer has been contacted.
- [x] PR #59 head `e7c29d9` and PR #60 head `e264a99` re-verified against GitHub; neither modified.

## B. Not done, deliberately

- [ ] No production access of any kind; no live Supabase call; no live payment.
- [ ] No staging project, staging migration, staging deployment, or asset upload.
- [ ] No asset deleted; the 897 premium files (401.8 MiB, about 421 MB) are still public and in Git history.
- [ ] No Git history rewrite, merge, or deployment.
- [ ] No code, SQL or database change for Razorpay isolation, partial refunds or disputes.
- [ ] No provider sandbox run (Razorpay, Apple, Google); no real-device run; no revocation measurement; no bucket-verify SQL run; no cache-header observation.

## C. Needs the owner's explicit approval (each is a separate approval)

| # | Approval | Why it is needed |
|---|---|---|
| 1 | Engage an external web/cloud reviewer and a separate payments reviewer (send the drafts in `12`, or your own) | Briefs A and B, invitation drafts, checklists and templates are ready; nothing has been sent |
| 2 | Create the separate staging Supabase project and staging site (owner's accounts); supply staging-only credentials through a secret store | Prerequisite for every STAGING-VERIFIED result |
| 3 | Run the staging runbook (`06-staging-runbook.md`) | Migration, upload, strict mode, live checks, rollback |
| 4 | Decide **D1** (partial refund changes access?) | PENDING |
| 5 | Decide **D2** (open dispute pauses access?) | PENDING |
| 6 | Decide **D3**: whether to implement the Razorpay isolation design (`09`, 9.4) and in what order | Needs a reviewed database and function change with its own tests |
| 7 | Decide **D4**: the Git history option (accept / rewrite / new private repository) | Permanent for existing clones and forks |
| 8 | Any production migration, public-copy removal, merge of #59/#60/the premium branch, deployment, or live payment | Not part of this handoff |

## D. Open findings the reviewers inherit

High: 897 files public now (H1); transition mode is not protection (H2); Git history exposure is permanent for existing clones (H3); **P-1 Razorpay test/live isolation not enforced (a production project with test keys would accept test payments)**.
Medium: revocation window unmeasured; real bucket policies unverified; rate limiter per instance and unmeasured at scale.
Low: restored-tab bounce, hard-coded worker path, public manifest, unknown signed-response caching, entitlement is all-or-nothing, case-colliding repository file names, stale README sentence (fixed for Part 5), no pre-authentication flood protection.
See `04-known-issues-and-exposure.md`.

## E. Payment blockers

No Razorpay test-mode run; no Apple Sandbox / Google licence-tester run; no native app or billing plugin (frozen finding F8); no real notification delivery; 62 staging scenarios BLOCKED; chargebacks modelled from documentation only; payment migration not rehearsed on staging data; Razorpay isolation (P-1); D1 and D2 undecided.

## F. Evidence summary (HISTORICAL, recorded for the `63f285d` era; the current matrix, run on `e2bc9b0`, is in `START-HERE.md` section 4)

LOCAL (historical, recorded as the `63f285d` code state; the exact commit of each run other than the mutation run is NOT VERIFIED now): node 400/400; database 201/201; bundle execution under Deno 2.1.4 and 2.9.6 98/98; Apple Deno 23/23; mutation 18 caught of 18 (M1-M13 and variants), recorded at `54827c7`, whose application code is identical to `63f285d`.
LOCAL (current, all run on `e2bc9b0`): node 407/407 (7 legacy-guard tests added after `63f285d`); database 201/201; bundle execution 98/98; Apple Deno 23/23; mutation 20 caught of 20 (M1-M13 and variants, plus M14 and M15, added in commit `8cd0099`). The heavy suites were not re-run on later documentation commits.
SIMULATED: gateway browser 17/17, boundary browser 15/15, admin UI 26/26, access browser 43/43 (fake server and storage).
STAGING-VERIFIED: none. UNVERIFIED: everything that depends on real Supabase, real Razorpay, real stores, real CDNs, real devices.

## G. Recommended reviewers

Web/cloud security reviewer (service workers, Supabase Auth/Storage/Edge Functions, CDN caching, authorization fuzzing) and a separate payments reviewer (Razorpay, Google Play Billing, StoreKit 2 and App Store Server API, ledger design, PostgreSQL migrations on live data, Indian recurring-payment rules). See file 08.
