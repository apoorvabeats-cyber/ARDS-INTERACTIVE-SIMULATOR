# 17. Final package audit (internal self-audit)

**This is an internal self-audit by the implementation team. It is NOT independent verification.** It checks whether the reviewer package is consistent, accurate and reproducible. It does not assess whether the product is secure, and it does not call anything production-ready.

- Audited: 2026-12-06 (IST evening), read-only, at commit `227c1a6d21682992a1b4834ff23846aa9fc48119`.
- Scope: the 21 files under `supabase/security-review/` (20 documents plus `START-HERE.pdf`), and the repository facts they claim.
- Not changed by this audit: application code, SQL, Edge Functions, payment logic, PRs, production, Git history, owner decisions D1-D4, findings F1-F8. This file is the only file created. **Nothing was committed or pushed.** Correcting the items below needs the owner's separate approval.
- Heavy test suites and the mutation run were **not re-run** in this audit. Their reference commit is `e2bc9b0` (section 8).

## 1. Repository and commit verification

| Check | Result | Evidence |
|---|---|---|
| Branch | `feature/ccu-premium-content-protection` | `git branch --show-current` |
| Local HEAD | `227c1a6d21682992a1b4834ff23846aa9fc48119` | `git rev-parse HEAD` |
| GitHub remote HEAD | `227c1a6d21682992a1b4834ff23846aa9fc48119`; local and remote are equal | `git ls-remote` |
| Working tree | Clean before this file was created (0 changed paths) | `git status` |
| `63f285d` ancestor of HEAD | Yes | `merge-base --is-ancestor` |
| `e2bc9b0` ancestor of HEAD | Yes | same |
| `f714656` ancestor of HEAD | Yes | same |
| Application code vs `63f285d` | **Unchanged**: empty diff for `supabase/functions`, `supabase/functions-bundled`, `supabase/sql`, `critical-care-universe`, `ccu-gateway-sw.js`, `404.html`, `index.html` | `git diff --stat 63f285d HEAD -- ...` |
| PR #59 | open, not merged, not draft, head `e7c29d9588a232188b57fc6a49ad34e1fc626050` (matches every document) | GitHub REST API |
| PR #60 | open, **draft**, not merged, head `e264a992ed597258ab9c6a58dfa0247ce06f2504` (matches every document) | GitHub REST API |
| Local PR worktrees | `/tmp/w59` = `e7c29d9...`, `/tmp/feat-trial` = `e264a99...` (read earlier this session, unmodified) | `git rev-parse` |
| Production contact | None in this audit | n/a |

PR heads are unchanged from the values recorded in `START-HERE.md`, `07`, `11`, `12`, `brief-A` and `brief-B`.

## 2. Document inventory (21 files)

| # | File | Role | Notes |
|---|---|---|---|
| 1 | `README.md` | Index, evidence labels | Lists 01-16; does not list 17 (not committed) |
| 2 | `START-HERE.md` | Reviewer onboarding, commits, matrix, F1-F8, D1-D4 | Current |
| 3 | `START-HERE.pdf` | PDF of the above | Generated at `f714656`; Markdown unchanged since (section 4) |
| 4 | `brief-A-web-cloud-security.md` | Reviewer A brief | Q1-Q12 |
| 5 | `brief-B-payment-security.md` | Reviewer B brief | Eight topics |
| 6-16 | `01`-`11` | Architecture, server/storage, revocation/tests, known issues, questions, staging runbook, payment handoff, reviewer profile, Razorpay isolation, owner decisions, final checklist | Corrections needed in `03`, `04`, `08`, `11` (section 11) |
| 17 | `12-reviewer-invitation-drafts.md` | Two drafts | Titled NOT SENT |
| 18 | `13-reviewer-selection-and-access-checklists.md` | Selection and access | Current |
| 19 | `14-report-template-A-web-cloud.md` | Template A | Current |
| 20 | `15-report-template-B-payment.md` | Template B | Current |
| 21 | `16-independent-reviewer-discovery.md` | Discovery guide | One overstated row (section 8) |

## 3. Link and reference integrity

- Every backticked document name `01`-`16`, README, START-HERE, `brief-A`, `brief-B` that appears in the package resolves to an existing file. **No broken package-document reference.**
- Every backticked repository path (about 200 distinct) resolves to a tracked file, except these, which are acceptable:
  - `_V3.html`, `_v2.html`, `_v3.html` (`03`): deliberately abbreviated file-name fragments.
  - `.github/workflows/migrate-premium-assets.yml` (`04`, L-11): a historical reference. The workflow was moved with `git mv` to `.github/legacy-disabled/migrate-premium-assets.yml.disabled`; the sentence says so.
  - `verified-upload.json` (`06`): an output file produced by a future staging run, not a tracked file.
- External links: see section 8.

## 4. Markdown versus PDF (`START-HERE`)

`START-HERE.md` has not changed since `f714656`, the commit that regenerated the PDF. Compared by extracting the PDF text:
- All 4 full hashes and all 5 short hashes appear the same number of times in both. **Match.**
- Test counts 407/407, 201/201, 98/98, 23/23, 17/17, 15/15, 26/26, 43/43, "20 caught, 0 survived" and the legacy-guard 7: present in both. **Match.**
- F1-F8 and D1-D4: all present in the PDF. **Match.**
- The PDF contains the same sections; five long words (for example hyphenated names) did not match only because of line-wrap hyphenation in the text extraction. The PDF is 5 pages.
- Not checked: visual layout (not rendered to images in this audit).

## 5. F1-F8 consistency

| ID | Finding (as frozen in `START-HERE.md` section 7) | Where it also appears | Consistent? |
|---|---|---|---|
| F1 | 897 premium files (401.8 MB) public | `04` H1, `11` D, `brief-A`, README, `14` | Yes, except the unit (D-06) |
| F2 | Public Git history holds the 897 files plus 42 deleted | `04`, `10` D4, `14`, `brief-A` | Yes; 42 matches `PREMIUM-HISTORY-EXPOSURE.md:8` |
| F3 | Strict mode not staging-verified; today's mode is `transition` | `04` H2, `11`, `14` | Yes; manifest check prints "transition" |
| F4 | Razorpay test/live isolation not enforced | `09`, `10` D3, `15` 6a, `brief-B`, `07`, `11` | Yes (section 7) |
| F5 | No real provider sandbox tests; 62 staging scenarios BLOCKED | `07`, `11`, `15` | Yes; `STAGING-RUN-RESULTS.md` says BLOCKED 62 of 62 |
| F6 | No real-device tests | `04`, `11`, `14` | Yes |
| F7 | No production bucket verification; signed-URL caching and revocation timing unmeasured | `03`, `04`, `11`, `14` | Yes |
| F8 | No native billing application exists | `10`, `11`, `15` | Yes |

The finding ids F1-F8 are used only in `START-HERE`, `10`, `11`, the templates and `16`. `04` uses a separate scheme (H1-H3, M-n, L-n). Both are internally consistent; a reviewer should be told the two schemes exist (informational, D-12). No finding is marked resolved anywhere.

## 6. D1-D4 decision status

| ID | Decision | Status in `10` | Other documents | Consistent? |
|---|---|---|---|---|
| D1 | Partial refund shortens access? | PENDING, not implemented | `START-HERE` s8, `11`, `07`, `15` | Yes |
| D2 | Open dispute pauses access? | PENDING, not implemented | same | Yes |
| D3 | Approve Razorpay isolation fix | PENDING, **not implemented** | `START-HERE` s8, `11` C6, `15`, `09` 9.4 | Yes |
| D4 | Git history: accept / rewrite / new private repo | PENDING, **no rewrite done** | `START-HERE` s8, `11` C7, `15`, `16` | Yes |

One stale statement (D-07): `brief-B` still says there are "two policy questions". No document records any decision as made.

## 7. Reviewer A and B scopes and shared rules

- **A** (Q1-Q12, F1/F2/F3/F6/F7) and **B** (eight topics, F4/F5/F8, D1-D3 comments) do not overlap contradictorily. D4 (history) is assigned to A in `10`/`16`; `brief-A` item 6 covers it.
- Finding statuses in both templates: **Confirmed, Probable, Not reproduced, Not tested** (each present twice in each template). Consistent.
- Environment labels: the templates use Local / Simulated / Staging / Production with an explicit mapping to LOCAL / SIMULATED / STAGING-VERIFIED / UNVERIFIED; the rest of the package uses the upper-case set. Consistent through the stated mapping.
- **Production testing is not authorised** is stated verbatim in `12`, `13`, `14`, `15`, `16`. `START-HERE` s5, `brief-A` and `brief-B` state "No production" / "No production access" with the same effect but different words (D-11, low).
- `12` is titled NOT SENT; `11`, `13` and `16` say no reviewer was contacted. No document describes any reviewer as engaged, appointed or verified.

## 8. Discovery guide (`16`): source and claim verification

Links were opened in this audit (read-only, public pages). "Loaded" means the page returned content.

| Reference | Result in this audit | Status |
|---|---|---|
| CREST home `crest-approved.org` | Loaded; links to the member directory and CREST Marketplace | Verified |
| CREST Marketplace `marketplace.crest.org/suppliers/` | Loaded earlier this session: 554 companies, filters locked unless logged in | Verified (earlier fetch) |
| DigiFortex CREST announcement | Loaded; dated 25 March 2026; says it achieved CREST accreditation for penetration testing | Verified as CREST's own announcement; the firm's service list is its CLAIM |
| SecurityBoat, Happiest Minds, INTERCERT (CREST entries) | Seen only in a search-result view of the Marketplace; their listing pages were **not** reopened in this audit | **OWNER TO VERIFY** on the CREST Marketplace |
| CERT-In `cert-in.org.in` | Loads, but the fetched copy shows only the site title; the empanelment route "Cyber Security Assurance, then Empanelment by CERT-In" is described by vendor help pages and could **not** be confirmed on the page | **OWNER TO VERIFY** (open the official site and find the PDF) |
| PCI SSC QSA page | Loaded; says qualification is not endorsement; the company list itself was not visible in the fetched text | Verified for the disclaimer; list contents **OWNER TO VERIFY** |
| Cobalt, HackerOne Pentest, Bugcrowd PTaaS | All load and describe pentest-as-a-service. HackerOne's page says testers are "carefully matched" and does not itself say "vetted" (other HackerOne documents do); vetting is each platform's CLAIM | Pages verified; "vetted testers" = **CLAIM, OWNER TO VERIFY** |
| Supabase security testing policy | Loaded earlier: customers may test their own project without approval; DoS, flooding and cross-tenant testing prohibited; Supabase-product vulnerabilities reported within 24 hours (the fetched copy was a cached copy dated 2026-12-05) | Verified; re-check before use |
| Supabase `supabase.com/security` | Loaded: the platform secures infrastructure; the customer secures the application (RLS, keys, access) | Verified |
| Razorpay responsible-disclosure and security pages | Both loaded | Verified |
| Razorpay webhook best-practice page | Loaded; says to verify `X-Razorpay-Signature` on the raw body before parsing | Verified |
| OffSec certification-verification help page | Loaded; QR code for certificates issued after 5 April 2022, OSID-based request otherwise | Verified |
| ISC2 `isc2.org/MemberVerification` | **Not fetched in this audit** (a permission prompt was pending). Earlier search results and third-party pages named this URL as the verification tool | **NOT VERIFIED here; OWNER TO VERIFY** |
| OWASP ASVS | Loaded; latest stable version 5.0.0 | Verified |
| Astra blog | Loaded. It is Astra's own blog post and ranks Astra first. It claims CERT-In empanelment and a publicly verifiable CREST certification. **It attributes PCI SSC authorisations mainly to a different firm (SISA)**; Astra's own table lists "PCI ASV" among its team credentials | **Overstated in `16`** (D-09); all Astra credentials are CLAIMS, **OWNER TO VERIFY** |

Claims check for `16`:
- **No price, availability or willingness to engage** is stated anywhere in `16` (section 11 of `16` says no estimate). Confirmed.
- **No individual** is presented as a verified candidate. Confirmed. All listed organisations are labelled starting points, "not a recommendation", "none contacted". Confirmed.
- **Payment-reviewer discovery is not presented as complete**: the Reviewer B table says "None verified". Confirmed.
- `16` uses the labels PUBLIC-SEEN / CLAIM / NOT CHECKED; it does not use the phrase "OWNER TO VERIFY" for the items above. See D-10.

## 9. Security limitations that remain open

None is resolved. Production-verified evidence exists for none of them.

| Limitation | Implemented | Tested locally | Simulated | Staging-verified | Production-verified | Still unknown |
|---|---|---|---|---|---|---|
| 897 premium files (401.8 MiB) public on `main` | n/a: exposure | inventory lists 897 | n/a | no | no | live fetch behaviour |
| Public Git history (897 files plus 42 deleted) | n/a: exposure | exposure listing | n/a | no | no | extent of existing clones |
| Strict mode vs transition mode | strict mode implemented; **mode today = transition** (manifest check) | gateway tests | browser tests vs a fake server | **no** | no | real storage behaviour |
| Razorpay test/live isolation (F4) | **not enforced** (design in `09`, NOT IMPLEMENTED) | static reading confirms the gap (see below) | n/a | no | no | exploit on a real project |
| Provider sandbox tests (F5) | server code written | fake-provider tests | yes | **no (62/62 BLOCKED)** | no | real provider behaviour |
| Real-device tests (F6) | n/a | desktop Chromium only | simulated | no | no | iOS/Android service-worker behaviour |
| Production bucket and policy (F7) | SQL written | not run | n/a | no | no | actual policy state |
| Signed-URL caching and revocation timing | design: link lifetime default 60 s, clamped 30-300 s (`assets.mjs`) | clamp tested | n/a | no | no | real caching, real revocation lag |
| No native StoreKit or Play Billing client (F8) | none exists | server contract tested with fakes | yes | no | no | all native flows |
| Rate limiter per instance | 60 calls/min and 1500 paths/5 min, in memory, fixed windows (`ratelimit.mjs:24`) | tested | n/a | no | no | behaviour at scale |
| Service-worker restored-tab bounce and other low items | documented in `04` | partly | partly | no | no | real devices |

Static check of the Razorpay gap, read from source in this audit (no execution, no credentials, no payment): `payment_transactions.environment` is `not null default 'Production'` (`ccu-payment-integrity-migration.sql:1193`); the Razorpay settlement inserts at lines 572 and 688 do not set it; the Edge Functions only read `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` and no source compares the key mode with the project. This agrees with `09`, `F4` and the briefs. It is source reading (LOCAL); the behaviour is UNVERIFIED.

## 10. Test evidence and commit attribution

Reference matrix (`START-HERE` section 4): every heavy result below was run on **`e2bc9b0`**, tree clean before and after.

| Suite | Result | Run against | Label |
|---|---|---|---|
| Node tests (includes 7 legacy-guard tests) | 407/407 | `e2bc9b0` | LOCAL |
| Database (real PostgreSQL 17) | 201/201 | `e2bc9b0` | LOCAL |
| Deno bundle execution (2.1.4 and 2.9.6) | 98/98 | `e2bc9b0` | LOCAL |
| Apple verification (Deno) | 23/23 | `e2bc9b0` | LOCAL |
| Gateway / boundary / admin UI / access browser | 17/17, 15/15, 26/26, 43/43 | `e2bc9b0` | SIMULATED |
| Mutation run | 20 caught, 0 survived | `e2bc9b0` | LOCAL / SIMULATED |
| Legacy guard | 7/7 | `e2bc9b0` (and in the node run) | LOCAL |
| Quick checks (drift checks, node tests, guard) | pass | `5ab062c`, `f714656`, `227c1a6` (each before it was committed) | LOCAL |
| Drift checks `inventory`, `manifest` | pass | `227c1a6`, re-run in this audit | LOCAL |

- The later documentation commits did **not** rerun the heavy suites, and no document claims they did (checked in `START-HERE` and `11`).
- Heavy-suite results are not attributed to `227c1a6`; this audit did not re-run them.
- **Attribution problem (D-03, D-04):** the 18-mutation run was recorded at commit `54827c7` (header of `PREMIUM-MUTATION-RESULTS.md` at `63f285d`). `54827c7` is an ancestor of `63f285d`, and application code is identical between them; mutants M14 and M15 were added later (commit `8cd0099`). So "20 mutation tests caught" cannot be a `63f285d`-era result.
- Which exact commit each `63f285d`-era node/DB/bundle/browser run used is **NOT VERIFIED** now; the documents label those results historical and superseded.

## 11. Discrepancies, stale references and unsupported claims

No automatic fixes were made. Line numbers are at `227c1a6`.

| ID | Severity | File and location | Problem | Impact | Recommended documentation correction |
|---|---|---|---|---|---|
| D-01 | Medium | `03-revocation-keys-tests.md` line 25 (section 3.3) | Says "18 deliberate defects: 18 caught"; the list ends at M13 and omits M14 and M15 | Contradicts `START-HERE` (20/20) and the current results file | State 20 defects, 20 caught on `e2bc9b0`; add M14, M15 (legacy-guard mutants) to the list; say the 18/18 run was at `54827c7` |
| D-02 | Medium | `08-reviewer-profile-and-logistics.md` line 30 | Comment says "# 18 mutants" | Reviewer will see 20 when they run the runner | Change to 20 mutants |
| D-03 | Medium | `11-final-handoff-checklist.md` line 51 (section F) | Under a heading "run at `63f285d`" it says "20 mutation tests caught of 20 (M1-M13 variants plus M14, M15)" | Misattributes a 20/20 result to `63f285d`; M14/M15 did not exist then | Replace with "18 of 18 (run at `54827c7`, same application code)" or delete the figures and point to `START-HERE` section 4 |
| D-04 | Medium | `START-HERE.md` line 114 (section 4 note) | "the same suites passed with the same counts at `63f285d`" then says node was 400, not 407 | "Same counts" is false for node (400 vs 407) and mutation (18 vs 20) | Say "similar suites passed at `63f285d` with node 400/400 and mutation 18/18 (run at `54827c7`); counts differ from the matrix". Regenerate the PDF afterwards |
| D-05 | Low | `README.md` line 51; `04-known-issues-and-exposure.md` line 39 | Repository-internal files "251 at `63f285d` (260 once this package is added)"; the current inventory has **274** | Stale count | State 251 at `63f285d` and 274 at the current tip, or remove the later figure |
| D-06 | Low | `START-HERE.md` F1 (line 135); `README.md` lines 7, 51; `04` line 7; `11` line 20; `brief-A` line 25 | "401.8 MB" is mebibytes: the 897 files total 401.78 MiB = about 421.3 MB decimal | Unit label is inaccurate by about 5% | Write "401.8 MiB (about 421 MB)" everywhere; regenerate the PDF |
| D-07 | Medium | `brief-B-payment-security.md` line 44 | "The two policy questions (partial refund, open dispute) are the owner's" | The package now has four pending decisions (D3 isolation approval and D4 history are also the owner's) | Say "decisions D1-D4 (see `10`) are the owner's; give risks and options only", and label topic 1 as F4/D3 |
| D-08 | Low | `11-final-handoff-checklist.md` line 8 | "(files 01-11, brief A, brief B)" | Package is now 01-16 (17 once committed) | Update the file range |
| D-09 | Medium | `16-independent-reviewer-discovery.md` line 59 (Astra row) | Says Astra holds PCI SSC authorisations on its own blog; the page attributes those mainly to another firm and lists only "PCI ASV" among Astra's team credentials | Overstates a credential | Reword: "claims CERT-In empanelment and CREST; PCI SSC status unclear on the page; all OWNER TO VERIFY" |
| D-10 | Low | `16` lines 33-35, 55-65, 79 | Uses CLAIM / NOT CHECKED but not the requested label OWNER TO VERIFY; ISC2 URL unverified in this audit; CERT-In route and CREST entries unconfirmed | Reader may take unverified items as checked | Add "OWNER TO VERIFY" to those rows (section 8 list) |
| D-11 | Low | `START-HERE` s5, `brief-A`, `brief-B` | Say "no production access"; templates and drafts say "Production testing is not authorised" | Same meaning, different wording | Add the exact sentence to `START-HERE` section 5 and both briefs |
| D-12 | Informational | `04` vs `START-HERE` | Two finding-id schemes (H/M/L and F1-F8) | Possible reader confusion | Add one sentence in `README` explaining both |
| D-13 | Informational | `START-HERE` section 2 | Does not mention the discovery guide `16` or this audit `17` | Reviewers may not find them | Optional pointer; README row 17 needed if `17` is committed |
| D-14 | Informational | `START-HERE.md` section 1 | The current branch tip is not named in any file (by design: a commit cannot name itself); the reference tip is `e2bc9b0` | Reviewers must use `git rev-parse`; this is documented | None needed; keep the instruction |

No material discrepancy was found in: commit hashes and PR heads, F1-F8 content, D1-D4 status, the Razorpay gap description, the production-access prohibitions, or the NOT SENT status of the invitations.

## 12. Final readiness verdict

**READY WITH DOCUMENTATION CORRECTIONS**

The package is internally consistent on the points that matter most (hashes, PR heads, findings, decisions, evidence labels, no engaged reviewer, production untouched). Four medium items (D-01 to D-04) and two more (D-07, D-09) should be corrected before the package is handed over, because they misstate test evidence, a policy list or a credential. None changes a finding or a decision.

This verdict applies to the *documentation package for an independent review only*. The product is **not** production-ready: all findings F1-F8 remain open, nothing is staging-verified, and no independent review has happened.

## 13. Owner decisions needed

1. Approve a documentation-only correction commit for D-01 to D-14 (and a regenerated `START-HERE.pdf`, if D-04 or D-06 is applied). I will not apply them without your approval.
2. Decide whether to commit this audit file (and add a README row 17).
3. Verify the OWNER TO VERIFY items yourself before contacting any firm.

## 14. Resolution record (added after the owner approved a documentation-only correction round)

Sections 1-13 above are the original audit as written at `227c1a6` and are kept unchanged. This section records what was done about each discrepancy. The corrections are in the documentation-only commit that follows `227c1a6`; a commit cannot name itself, so its hash is in the handoff message and in `git log`.

| ID | Resolution |
|---|---|
| D-01 | `03` section 3.3 now gives the current result (20 caught of 20, on `e2bc9b0`), the historical 18/18 run (recorded at `54827c7`), and says M14 and M15 were added in `8cd0099`; M14 and M15 are listed |
| D-02 | `08` now says 20 mutants (M1-M15 with variants) |
| D-03 | `11` section F is labelled HISTORICAL; the `63f285d`-era mutation result is now 18/18 at `54827c7`, and the current results are listed separately as run on `e2bc9b0`. It says the heavy suites were not re-run on later documentation commits and that the exact commit of the other `63f285d`-era runs is NOT VERIFIED now |
| D-04 | `START-HERE.md` section 4 replaces "the same counts" with a table: `63f285d` era node 400 and mutation 18; `339a687` (superseded); `e2bc9b0` node 407 and mutation 20. The PDF was regenerated |
| D-05 | `README.md` and `04` now give 251 at `63f285d` and 274 at `227c1a6`, and say the count changes whenever tracked files are added |
| D-06 | "401.8 MB" became "401.8 MiB (about 421 MB)" in `START-HERE`, `README`, `04`, `11` and `brief-A`. Generated reports outside this package (for example `PREMIUM-EXPOSURE-AUDIT.md`) were not edited |
| D-07 | `brief-B` now lists the four pending owner decisions D1-D4, labels topic 1 as frozen finding F4 and decision D3, and says the isolation design is NOT IMPLEMENTED |
| D-08 | `11` now says files 01-16, with the audit record as file 17 |
| D-09 | `16` no longer attributes PCI SSC status to Astra; all Astra credentials are marked OWNER TO VERIFY |
| D-10 | `16` has a new OWNER TO VERIFY label and applies it to the CERT-In route, the PCI list contents, the platform "vetted" claims, the three CREST Marketplace entries, Astra, and the ISC2 link |
| D-11 | The sentence "Production testing is not authorised." now appears in `START-HERE` section 5, `brief-A` and `brief-B`, as in the templates and drafts |
| D-12 | `README.md` has a short section explaining the F-id and H/M/L schemes |
| D-13 | `START-HERE.md` section 2 points to `16` and `17`; `README.md` has a row for `17` |
| D-14 | No change needed (documented by design) |

Not changed by the corrections: findings F1-F8 (meaning and status), decisions D1-D4 (all PENDING), application code, SQL, Edge Functions, payment logic, PRs, and any external credential check. The verdict in section 12 is unchanged: the package is documentation for an independent review only, and the product is not production-ready.

## 15. Later additions (after section 14)

- **Missed stale line (found by the owner, corrected):** `START-HERE.md` section 5 still said "The two open policy questions (partial refund; open dispute) are hers, not yours." This audit did not catch it. It now reads "The four pending owner decisions (D1-D4) are hers, not yours." The PDF was regenerated.
- **File added:** `18-reviewer-selection-worksheet.md`, a blank fill-in worksheet for evaluating and selecting the two reviewers, with a short checklist that points to `16` and `13`. It has a row in `README.md`. The package now has files 01-18 plus the two briefs, `START-HERE.md` and `START-HERE.pdf`.
- **File added:** `19-premium-asset-migration-readiness.md` (migration readiness gate; NOT READY; no item STAGING-VERIFIED). Writing it found five documentation contradictions (C-1..C-5 in that file), corrected in a later documentation-and-generated-planning-data round: the stale `upload-plan.json` and `MIGRATION-DRY-RUN.md` regenerated (115 case-safe keys), MiB wording in the dry-run, a staging-only placeholder in `PREMIUM-LIVE-VERIFICATION.md`, the 60-second signed-link default in `README-access.md`, and the repository-internal count.
- **Count reconciliation (D-05 follow-up):** the inventory gave 274 at `227c1a6` (the figure in section 3 and D-05 above, kept as written), 276 at `80fc614`, and 277 once file 19 is tracked. Premium (897) and public-required (57) are unchanged. The figures in sections 1-13 are historical and are not rewritten; the source is `supabase/premium/inventory.csv`.
- Findings F1-F8 and decisions D1-D4 are unchanged; D1-D4 remain PENDING. The verdict in section 12 is unchanged.
