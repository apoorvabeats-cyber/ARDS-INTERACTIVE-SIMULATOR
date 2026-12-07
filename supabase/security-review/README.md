# CCU security review package (handoff for an independent reviewer)

Branch `feature/ccu-premium-content-protection`. Package written 2026-12-06 against the commit named in the handoff report (`git log -1 -- supabase/security-review`). The code under review is commit `63f285d`; this package adds documents only, no code.

**Who wrote this:** the implementation team. Every finding, test and claim here is an **implementation-team self-audit**. None of it is independent. The purpose of the package is to let someone who did not write the code check it.

**Nothing has been deployed, migrated, uploaded, merged or rewritten. Production is untouched. No staging environment exists.** The 897 premium files (401.8 MiB, about 421 MB) are still public on `main` and in Git history. A local pass does not mean they are protected.

## Two finding-id schemes

`START-HERE.md` freezes the findings as **F1-F8**. `04-known-issues-and-exposure.md` uses its own list (H1-H3 high, M-n medium, L-n low). They describe the same open items from different angles; neither marks anything resolved, and the F-ids are the ones the reviewers' reports should cite.

## Evidence labels (used in every file of this package)

| Label | Meaning |
|---|---|
| **LOCAL** | Ran here and passed against real components: real Deno, real PostgreSQL, real Chromium with a real service worker |
| **SIMULATED** | Ran here against a fake: fake storage (including a fake case-insensitive store), fake `get-asset-url` or fake Razorpay/Apple/Google in tests, a script standing in for a deploy |
| **STAGING-VERIFIED** | Observed in a separate staging Supabase project. **Nothing in this package has this label yet.** |
| **UNVERIFIED** | Reasoned or documented only; no test exists or could run here. Needs staging or human judgment |

Static source reading is never counted as runtime proof.

## Reading order

**Independent reviewers: begin with `START-HERE.md`** (onboarding, commits, dependencies, commands, boundaries, deliverables, frozen findings register).

| # | File | Contents |
|---|---|---|
| 1 | `01-architecture.md` | Architecture, trust-boundary diagram, authentication and entitlement flow, premium asset delivery flow |
| 2 | `02-server-storage-ratelimit-cache.md` | `get-asset-url` design, storage policy design, rate limiter, cache-control behaviour |
| 3 | `03-revocation-keys-tests.md` | Revocation window, canonical key mapping, mutation results, regression results |
| 4 | `04-known-issues-and-exposure.md` | Known vulnerabilities and limitations, production exposure, Git history, corrections to earlier reports |
| 5 | `05-reviewer-questions.md` | Twelve specific questions with where to look and a suggested test for each |
| 6 | `06-staging-runbook.md` | The exact staging sequence (NOT executed) |
| 7 | `07-payment-review-handoff.md` | PR #59 and PR #60, verified heads, payment review requirements |
| 8 | `08-reviewer-profile-and-logistics.md` | Recommended reviewer skills, access needed, how to reproduce the local results |
| 9 | `09-razorpay-isolation-risk.md` | Razorpay test/live isolation: exact risk, scenarios, recommended server-side design (not implemented) |
| 10 | `10-owner-decisions-pending.md` | Four decisions awaiting the owner (D1 partial refund, D2 open dispute, D3 Razorpay isolation approval, D4 Git history); none implemented |
| A | `brief-A-web-cloud-security.md` | Self-contained brief for the web/cloud security reviewer |
| B | `brief-B-payment-security.md` | Self-contained brief for the payment security reviewer |
| 11 | `11-final-handoff-checklist.md` | Final checklist: what is done, what is not, what needs approval |
| 12 | `12-reviewer-invitation-drafts.md` | Two invitation drafts (web/cloud, payments). **Not sent.** |
| 13 | `13-reviewer-selection-and-access-checklists.md` | Reviewer selection checklist and safe-access checklist |
| 14 | `14-report-template-A-web-cloud.md` | Report template for the web/cloud reviewer |
| 15 | `15-report-template-B-payment.md` | Report template for the payment reviewer |
| 16 | `16-independent-reviewer-discovery.md` | How to find and verify two independent reviewers: sources, checks, red flags, comparison table (no candidate contacted or verified) |
| 17 | `17-final-package-audit.md` | The team's internal self-audit of this package (not independent): checks, 14 discrepancies found, and how each was resolved |
| 18 | `18-reviewer-selection-worksheet.md` | Blank fill-in worksheet to evaluate and select the two reviewers (nothing pre-filled) |

## Existing reports (unchanged, authoritative detail)

`supabase/PREMIUM-SELF-AUDIT.md`, `PREMIUM-MUTATION-RESULTS.md`, `PREMIUM-TRUST-BOUNDARY.md`, `PREMIUM-REVOCATION-WINDOW.md`, `PREMIUM-HISTORY-REMEDIATION.md`, `PREMIUM-DEVICE-TEST-PLAN.md`, `PREMIUM-KEY-MAPPING.md`, `PREMIUM-CONTENT-ARCHITECTURE.md`, `PREMIUM-ACCESS-TRACE.md`, `PREMIUM-MIGRATION-PLAN.md`, `PREMIUM-LIVE-VERIFICATION.md`, `PREMIUM-EXPOSURE-AUDIT.md`, `PREMIUM-HISTORY-EXPOSURE.md`. This package summarises and indexes them; where a number differs, section 4 of file 04 says which is current.

## Key facts at a glance

- Premium files: **897** (401.8 MiB, about 421 MB): 335 images, 172 scripts, 149 pages, 89 3D models, 58 audio, 48 videos, 28 data files, 14 stylesheets, 4 text. Public-required: 57. Repository-internal: 251 at `63f285d`, 274 at `227c1a6`, 276 at `80fc614`, 277 once file 19 is tracked (the count changes whenever tracked files are added; the current figure is in `supabase/premium/inventory.csv`, which is the source).
- Server: Supabase Edge Function `get-asset-url` (Deno). Storage: private bucket `ccu-premium`. Browser: service worker `ccu-gateway-sw.js` (scope `/`).
- Gateway mode today: **transition** (public copies still served as a fallback). Only **strict** mode plus removal of public copies protects anything.
- Price and policy unchanged: Rs 580/month, 15-minute trial, beta rules, no voluntary refunds.
