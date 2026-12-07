# 16. Independent reviewer discovery and selection guide

Prepared 2026-12-06 by the implementation team for the owner (Dr. Apoorva Chandra). **Nothing in this file has been acted on.** No reviewer, firm, directory or platform has been contacted; no account was created; no repository access was shared; no invitation was sent. No candidate has accepted or agreed to anything. Owner decisions D1-D4 are unchanged and PENDING.

## 1. Honest summary

- **No individual reviewer is verified.** A web search can show that a firm *claims* or is *listed* as qualified. It cannot show that a person is available, independent, affordable, or good at *this* codebase. So this file gives a **discovery process and a starting list of places to look**, not a vetted shortlist.
- Section 5 names the few organisations whose listing or announcement I actually saw, with exactly what the source shows and what it does not. They are **starting points to evaluate, not recommendations**.
- **No price or availability is stated.** The only figures found were in competitors' marketing pages, which are not a reliable source, so none is used.
- Recommendation: **two separate reviews** (section 8).

## 2. Evidence labels used in this file

| Label | Meaning |
|---|---|
| **PUBLIC-SEEN** | I read it on the named public page on 2026-12-06. It is the source's own statement; re-check before relying on it (directories change) |
| **CLAIM** | A firm's or a third party's marketing statement. Not checked against a primary source |
| **NOT CHECKED** | Needed for a decision; nobody has checked it yet |
| **OWNER TO VERIFY** | Not confirmed on a primary page by the team (including in the final package audit, `17-final-package-audit.md`). The owner must check it directly before relying on it |

## 3. What each reviewer must be able to do

**Reviewer A: web, cloud and application security.** Demonstrated, checkable work in: Supabase architecture, PostgreSQL row-level security and Edge Functions (Deno); private object storage and signed URLs; service-worker security and browser caching; CDN caching, public-asset exposure and revocation; GitHub Pages and public Git-history exposure; authentication, authorisation and entitlement enforcement. Deliverable: report per `14-report-template-A-web-cloud.md`.

**Reviewer B: payment security.** Demonstrated, checkable work in: Razorpay subscriptions and webhook verification; Apple App Store Server API and receipt verification; Google Play Billing and purchase verification; test-versus-live environment isolation (frozen finding F4); refunds, disputes, chargebacks and entitlement reconciliation; server-side payment security and database integrity. Deliverable: report per `15-report-template-B-payment.md`.

The detailed checklists are in `13-reviewer-selection-and-access-checklists.md`. This file adds how to find and verify people.

## 4. Where to look (discovery sources)

| Source | What it can verify | Limits | Link |
|---|---|---|---|
| **CREST Marketplace** (supplier directory) | Company is a CREST member with a stated accreditation or specialism (for example Penetration Testing), region, size, years of membership, other certifications. PUBLIC-SEEN: 554 companies listed; most filters need a free login | Company accreditation is not an individual's skill; "accredited" and "registered/certified" apply at different levels (company vs person); the page does not explain how to verify an entry, so confirm directly with CREST | https://marketplace.crest.org/suppliers/ and https://www.crest-approved.org/ |
| **CERT-In empanelled auditors** (India) | Firm appears on the government's list of empanelled information-security auditing organisations. The list is published as a PDF on the CERT-In site (reported route: Cyber Security Assurance, then Empanelment by CERT-In; **OWNER TO VERIFY**: the audit's copy of the home page showed only its title, so the route is taken from vendor help pages and is not confirmed) | Empanelment is audit and compliance oriented; it does not show Supabase, service-worker or payment expertise. Old copies of the list circulate on document-sharing sites: use only the official site | https://www.cert-in.org.in |
| **PCI SSC listings** (Qualified Security Assessors and others) | Firm is on PCI SSC's list of qualified assessors; PCI SSC states it does not endorse them and cannot guarantee the list is current (the list's contents were not visible in the audit's copy: **OWNER TO VERIFY** any firm on it) | PCI DSS assessment is about cardholder-data compliance, not a review of subscription-ledger logic, entitlement or webhook design. Useful as a credibility filter for Reviewer B, not as proof of fit | https://www.pcisecuritystandards.org/assessors_and_solutions/qualified_security_assessors |
| **Pentest-as-a-service platforms** (Cobalt, HackerOne Pentest, Bugcrowd PTaaS) | Platforms that match a client with vetted testers and manage scoping, findings and retests | "Vetted" is the platform's CLAIM and **OWNER TO VERIFY** (HackerOne's page says testers are "carefully matched"; other platform documents use the word "vetted"). Tester skills vary; ask for the named testers' relevant work. Some platforms may have minimum engagement sizes (NOT CHECKED) | https://www.cobalt.io/services , https://www.hackerone.com/index.php/product/pentest , https://www.bugcrowd.com/products/pen%2Dtest-as-a-service/ |
| **Independent consultants and security researchers** | Individual track record: published research, conference talks, disclosed vulnerabilities, references | Found by referral, public write-ups and professional networks; each must be verified individually (section 6) | none single; not researched in this pass |
| **Supabase-specific specialists** | Prior Supabase RLS, storage and Edge Function findings | PUBLIC-SEEN: Supabase's own security page says the platform is shared-responsibility and that application-level security (RLS, keys, access) is the customer's. Specialists are best found through their published Supabase-specific work; no specialist was verified here | https://www.supabase.com/security and https://supabase.com/docs/guides/security/security-testing |

Not researched in this pass (the owner or a later pass may): Supabase and Razorpay community and partner channels, OWASP chapter members, bug-bounty leaderboards, professional referrals.

### Facts from official documents that affect the engagement (PUBLIC-SEEN, re-check before use)

- **Supabase** states that customers may run security assessments of their *own* hosted project (Auth, Database, Edge Functions, Storage, Realtime) without prior approval, within its Acceptable Use Policy. It prohibits denial-of-service testing, request flooding and cross-tenant attacks, and requires any vulnerability found in a Supabase *product* to be reported to Supabase within 24 hours of finishing testing. This matters only for a future, separately approved staging project (it does not authorise anything now). Source: https://supabase.com/docs/guides/security/security-testing
- **Razorpay** publishes a responsible-disclosure policy and security documentation, including guidance to verify the payment signature and the webhook signature on the raw body. A reviewer must not test Razorpay's own systems; the review is of CCU's code. Sources: https://razorpay.com/responsible-disclosure/ , https://razorpay.com/docs/security/ , https://razorpay.com/docs/payments/payment-gateway/s2s-integration/test-s2s/best-practices/security.md
- **OWASP ASVS 5.0.0** (stable, May 2025) is a recognised open standard a reviewer can map findings to; ask each candidate which standards they test against. Source: https://owasp.org/projects/ASVS

## 5. Starting list of organisations (not a vetted shortlist)

Each entry shows only what a public page showed me. **None has been contacted, none is recommended, none is confirmed independent or available, none is confirmed to have Supabase or Razorpay experience.** Rows are in no order.

**For Reviewer A (web and cloud)**

| Organisation | What I saw | Source | Still to confirm (NOT CHECKED) |
|---|---|---|---|
| SecurityBoat Cybersecurity Solutions Pvt Ltd | Listed in the CREST Marketplace with the Penetration Testing accreditation, ISO 27001 shown, India, 1 year of membership | PUBLIC-SEEN: CREST Marketplace listing (search result view). **OWNER TO VERIFY** on the Marketplace: the listing page was not reopened in the audit | Current accreditation; named testers; Supabase, service-worker, storage experience; references; availability; price |
| Happiest Minds Technologies Private Ltd | Listed in the CREST Marketplace with Penetration Testing, 6 years of membership, ISO 27001 and US SOC 2 (Type 2) shown, India | PUBLIC-SEEN: CREST Marketplace listing (search result view). **OWNER TO VERIFY** on the Marketplace: the listing page was not reopened in the audit | Same as above; a large firm: ask for a small named team and a lead who is not the project's salesperson |
| INTERCERT | Listed in the CREST Marketplace with Penetration Testing, ISO 27001 shown, India, 1 year of membership | PUBLIC-SEEN: CREST Marketplace listing (search result view). **OWNER TO VERIFY** on the Marketplace: the listing page was not reopened in the audit | Same as above |
| DigiFortex | CREST site published an announcement (25 March 2026) that it achieved CREST accreditation for penetration testing; it describes itself as US- and India-incorporated and lists web, mobile, API and cloud testing | PUBLIC-SEEN: https://www.crest-approved.org/digifortex-achieves-crest-accreditation-for-penetration-testing-services/ (the service list is the firm's own CLAIM) | Same as above; a newly accredited firm: ask for completed engagements |
| Astra Security | Its own blog post (written by Astra, ranking Astra first) **claims** CERT-In empanelment and a publicly verifiable CREST certification. The same page attributes PCI SSC authorisations mainly to a different firm; it lists "PCI ASV" only among Astra's own team credentials. **No PCI SSC status is attributed to Astra here** | CLAIM: https://www.getastra.com/blog/compliance/cert-in-pentesting-companies/ (a vendor article; treat as marketing). All Astra credentials: **OWNER TO VERIFY** | Check CERT-In, CREST and PCI SSC lists directly; everything in the first row |

**For Reviewer B (payments)**

| Organisation | What I saw | Source | Still to confirm (NOT CHECKED) |
|---|---|---|---|
| None verified | I found **no organisation** whose public pages show the specific mix needed (Razorpay subscriptions and webhooks, Apple and Google store verification, ledger and entitlement design). A PCI QSA list and general pentest firms exist (section 4), but PCI assessment is not the same skill | n/a | Search by evidence of past payment-system reviews: ask candidates for anonymised reports, published research or references on subscription, webhook and ledger reviews. Use the PCI SSC list as a credibility filter, not as the selection |

If the owner wants a name to evaluate for B, the practical route is a firm from section 4 that can name a **specific payment-security lead** with checkable prior work (section 6), or a platform tester matched on payments (platform CLAIM).

## 6. Independence and credential verification checklist

**Identity and company**
- [ ] The person or firm appears under that exact name on the directory used (CREST, CERT-In, PCI SSC); confirm via the directory itself or the directory's own contact, not via the candidate's logo or badge.
- [ ] Company registration and a real business address are checkable; the contact uses a company email domain that matches the website.
- [ ] Named individual testers are provided in writing; the person on the call is the person doing the work (not only a salesperson).
- [ ] Video call with the named tester before engagement.

**Individual certifications (only if claimed; certificates support but do not replace past work)**
- [ ] OffSec (OSCP, OSWE, OSWA): verify through OffSec's digital-credential or QR link, or by OffSec's verification request. Source: https://help.offsec.com/hc/en-us/articles/360040160152
- [ ] ISC2 (for example CISSP): verify through the ISC2 member verification tool (last name and member ID). Source: https://www.isc2.org/MemberVerification (link named by third-party pages; **OWNER TO VERIFY**, it was not opened in the audit)
- [ ] CREST individual certifications: confirm the level (practitioner, registered, certified) with CREST.
- [ ] Any other certification: verify with the issuing body, not via a screenshot.

**Evidence of previous assessments**
- [ ] One or two redacted sample reports for similar work (web/cloud, or payments), showing severity, reproduction steps and retest.
- [ ] Published research, disclosed vulnerabilities or talks that show the relevant skill.
- [ ] At least two references the owner contacts independently, who confirm the work was done by the named people.
- [ ] Experience specific to the stack: Supabase RLS, Storage and Edge Functions for A; Razorpay, StoreKit/App Store Server API and Google Play Billing for B.

**Independence and conflicts**
- [ ] Did not write, review, advise on or contribute to any CCU code, SQL, payment logic or documents (including as a freelancer or through an AI-assisted tool they operate).
- [ ] No financial interest in the result; fees are not contingent on a clean report or on selling remediation.
- [ ] Not an employee, contractor, family member or close associate of the owner or the implementation team.
- [ ] Not simultaneously the remediation vendor for the same findings (it is acceptable to retest fixes, but a reviewer who is paid to fix cannot grade their own fix).
- [ ] Discloses any relationship with Supabase, Razorpay, Apple, Google or hosting providers that could affect the report.
- [ ] A generic developer code review is not accepted as an independent security assessment.

**Red flags**
- Guarantees of "no vulnerabilities", "100% secure" or a fixed certificate regardless of findings.
- Pressure to start immediately, pay in advance in full, or share credentials or a production database.
- A report that is only automated scanner output, with no manual reproduction.
- Refuses to name testers, give references or show any redacted sample.
- Badges and logos with no verifiable listing; certificates only as screenshots.
- Wants service-role keys, live payment credentials or customer data (never provided).
- Offers a quick "certification" rather than findings and a retest.
- Cannot explain what they would test in a service worker, signed-URL or webhook design.
- Uses AI-based tools on your code without saying so or without a data-handling statement.

## 7. Suggested engagement scope (for the owner to approve before anything is sent)

- **Type:** independent security assessment of **code and design**, starting offline from the public repository at the commits named in `START-HERE.md`; reproduction by the documented offline commands. No production access. Any staging step only with the owner's separate written approval and staging-only credentials (`13-reviewer-selection-and-access-checklists.md`).
- **Reviewer A scope:** the 12 questions in `brief-A-web-cloud-security.md`; frozen findings F1, F2, F3, F6, F7 (verify, do not downgrade without own evidence); staging migration and rollback design (`06-staging-runbook.md`, not executed).
- **Reviewer B scope:** PR #59 and PR #60; the topics in `brief-B-payment-security.md`; frozen findings F4, F5, F8; risk comments on D1 and D2; comment on the D3 design in `09-razorpay-isolation-risk.md`. The reviewer does not decide D1-D4.
- **Deliverable:** one written report per reviewer using templates `14` and `15`; every finding Confirmed, Probable, Not reproduced or Not tested; every test Local, Simulated, Staging or Production (Production not authorised).
- **Retest:** at least one retest round on the fixed commit included in the quote.
- **Boundaries:** **Production testing is not authorised.** Read-only access; no credentials, customer data or live payment access; vulnerabilities found in Supabase's own products are reported by the reviewer to Supabase per its policy; nothing is tested against Razorpay's systems.

## 8. Recommendation: one firm or two?

**Do two separate reviews, by two different individuals, preferably from two different organisations.** Reasons: the skills barely overlap (service workers, storage and CDN caching versus payment ledgers, webhooks and store verification); the two reports should not be able to soften each other; it limits the damage if one reviewer proves a poor fit; and a single "generalist" reviewing both is the likeliest way to get a shallow report on one half.

**One firm for both is acceptable only if** it demonstrates, in writing and checkably: a named lead for web/cloud and a *different* named lead for payments, each with their own prior reports and references; two separate written reports with separate sign-off; and quotes that price the two scopes separately so the owner can drop one.

## 9. Comparison framework (fill in per candidate; do not score without evidence)

| Criterion | What good looks like | Evidence required | Candidate 1 | Candidate 2 | Candidate 3 |
|---|---|---|---|---|---|
| Domain expertise | Past work on the same stack and threat model | Sample report, research, references | | | |
| Named testers | Individuals named in writing, with checkable credentials | Verified certificates, CVs | | | |
| Independence | None of the section 6 conflicts | Written declaration | | | |
| Method | Manual code review and reproduction, standards mapping (for example ASVS 5.0.0) | Methodology document | | | |
| Deliverables | Report per template, evidence, code references, retest | Contract clause | | | |
| Confidentiality | NDA, data handling, AI-tool statement, subcontractor disclosure | Written terms | | | |
| Cost transparency | Fixed scope and price, retest included, no hidden day-rate overrun | Written quote | | | |
| Availability | Start and finish dates the tester commits to | Written dates | | | |
| References | Two contacted by the owner | Notes from calls | | | |

Score each row 0 (no evidence), 1 (claim only), 2 (verified). Prefer a candidate with fewer claims and more verified rows over a famous name with none.

## 10. Questions to ask before hiring

1. Who exactly will do the work, and what have they reviewed that resembles this (service-worker gateway with signed URLs; subscription payments with Razorpay and store receipts)?
2. May we see a redacted sample report, and can we speak to two references?
3. What is your method? Do you read source and reproduce findings manually, and what do you use besides scanners?
4. Which standards do you map findings to? Do you grade severity with reasoning, and how do you label what you did not test?
5. Have you had any involvement with this project, its authors, Supabase, Razorpay, or a competitor?
6. What do you need from us, and what will you never ask for? (We provide read-only repository references only; no credentials or customer data.)
7. How do you handle a finding in a third party's system (Supabase, Razorpay)?
8. Do you use AI-assisted tools on our code, and where does the data go?
9. Do you subcontract any of the work?
10. What are the fixed price, the timeline, and what does the retest include?
11. What happens if you find nothing, or find something critical on day one?
12. Can you commit in writing that the report may state "not ready" for staging or production?

## 11. Cost

**No estimate is given.** The only numbers I found were in vendor-comparison marketing pages written by competitors, which are not reliable. Cost is to be obtained as a written, fixed-scope quote per section 7, with the retest included, from each candidate.

## 12. Recommended next step for the owner

1. Decide whether to proceed with two separate reviews (recommended) and approve the section 7 scope.
2. Create a free account at the CREST Marketplace yourself (most filters need a login) and filter by penetration testing, region and cyber-security focus; also open the official CERT-In list and the PCI SSC list. I will not create accounts for you.
3. Build a short list of three firms or individuals per reviewer by applying section 6, and fill in the section 9 table.
4. Approve each contact in writing before anyone is invited. The unsent drafts are in `12-reviewer-invitation-drafts.md`.
5. After you choose a reviewer, approve access under `13-reviewer-selection-and-access-checklists.md`. Nothing else (staging, credentials, merges, decisions D1-D4) happens before your separate approval.

Sources were read on 2026-12-06; directories and policies change, so re-check each before relying on it.
