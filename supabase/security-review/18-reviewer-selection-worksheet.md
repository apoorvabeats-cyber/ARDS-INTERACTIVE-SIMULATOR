# 18. Reviewer selection worksheet (blank; for the owner)

A fill-in form. **Every field is blank on purpose.** No candidate, credential, reference, score, price or availability has been entered by the implementation team, and nobody has been contacted. Copy the section for each candidate you evaluate. Sources and verification guidance: `16-independent-reviewer-discovery.md`. Selection and access rules: `13-reviewer-selection-and-access-checklists.md`. Report format the reviewer will use: `14-report-template-A-web-cloud.md` or `15-report-template-B-payment.md`.

Credential rule used throughout: write a credential under **Claimed** when the candidate told you or a web page says it; move it to **Independently verified** only after you checked it with the issuing body or official directory yourself, and record how and when.

---

## A. Web and cloud security reviewer

Expertise to evaluate: Supabase security and PostgreSQL RLS; Edge Functions and server-side authorisation; private storage and signed URLs; service workers, CDN and browser caching; premium-asset protection and revocation; public Git history and repository exposure.

**1. Candidate**
- Organisation: ______________________ Website: ______________________
- Named lead reviewer: ______________________
- Other named team members: ______________________

**2. Credentials**

| Credential | Holder | Claimed (source) | Independently verified (how, date, by whom) |
|---|---|---|---|
| | | | |
| | | | |
| | | | |

**3. Previous comparable assessments** (redacted sample or description; what the work covered; who did it)
1. ______________________ 2. ______________________

**4. Professional references** (contacted by the owner; note what they confirmed)

| Name and role | Contact | Date contacted | Confirmed work was done by the named lead? |
|---|---|---|---|
| 1. | | | |
| 2. | | | |

**5. Independence and conflict-of-interest declaration** (candidate to complete in writing)
- Involvement with CCU, its authors or its code: ______  Financial interest in the result: ______
- Relationship with Supabase, hosting providers or competitors: ______  Will also sell the fix: ______
- Signed / date: ______________________

**6. Confidentiality and data handling**
- NDA or terms agreed: ______  Where our material is stored: ______
- AI-assisted tools used on our code (yes/no, which, data path): ______  Subcontractors: ______

**7. Proposed scope and deliverables**
- Scope matches `brief-A-web-cloud-security.md` (Q1-Q12) and frozen findings F1, F2, F3, F6, F7: ______
- Deliverable matches `14-report-template-A-web-cloud.md`; retest included: ______
- Methodology (manual review and reproduction, standards used): ______

**8. Quoted cost** (owner to complete from a written quote): ______________________

**9. Availability** (owner to complete from written dates): Start ________ Finish ________

**10. Scoring matrix** (owner scores 0 = no evidence, 1 = claim only, 2 = verified; leave blank until evidence is in)

| Criterion | Score | Evidence note |
|---|---|---|
| Technical expertise (the six areas above) | | |
| Independence | | |
| Methodology | | |
| References | | |
| Value (scope, cost, retest) | | |
| **Total** | | |

**11. Owner's final decision**
- [ ] Approved for contact   [ ] Approved to engage   [ ] Not selected
- Owner signature: ______________________ Date: ______________
- Access to be shared (only after approval; see `13`): ______________________

---

## B. Payment security reviewer

Expertise to evaluate: Razorpay subscriptions and webhook verification; test/live environment isolation; Apple App Store Server API; Google Play Billing; refunds, disputes and chargebacks; server-side entitlement and payment reconciliation.

**1. Candidate**
- Organisation: ______________________ Website: ______________________
- Named lead reviewer: ______________________
- Other named team members: ______________________

**2. Credentials**

| Credential | Holder | Claimed (source) | Independently verified (how, date, by whom) |
|---|---|---|---|
| | | | |
| | | | |
| | | | |

**3. Previous comparable assessments** (payment, subscription, webhook, ledger or store-billing reviews; redacted sample or description)
1. ______________________ 2. ______________________

**4. Professional references** (contacted by the owner; note what they confirmed)

| Name and role | Contact | Date contacted | Confirmed work was done by the named lead? |
|---|---|---|---|
| 1. | | | |
| 2. | | | |

**5. Independence and conflict-of-interest declaration** (candidate to complete in writing)
- Involvement with CCU, its authors or its code: ______  Financial interest in the result: ______
- Relationship with Razorpay, Apple, Google or competitors: ______  Will also sell the fix: ______
- Signed / date: ______________________

**6. Confidentiality and data handling**
- NDA or terms agreed: ______  Where our material is stored: ______
- AI-assisted tools used on our code (yes/no, which, data path): ______  Subcontractors: ______
- Agrees never to receive live payment credentials, service-role keys or customer data: ______

**7. Proposed scope and deliverables**
- Scope matches `brief-B-payment-security.md` (eight topics, including Razorpay isolation, frozen finding F4) and F5, F8: ______
- Will give risk comments on D1-D3 without deciding them: ______
- Deliverable matches `15-report-template-B-payment.md` (including section 6a); retest included: ______

**8. Quoted cost** (owner to complete from a written quote): ______________________

**9. Availability** (owner to complete from written dates): Start ________ Finish ________

**10. Scoring matrix** (owner scores 0 = no evidence, 1 = claim only, 2 = verified; leave blank until evidence is in)

| Criterion | Score | Evidence note |
|---|---|---|
| Technical expertise (the six areas above) | | |
| Independence | | |
| Methodology | | |
| References | | |
| Value (scope, cost, retest) | | |
| **Total** | | |

**11. Owner's final decision**
- [ ] Approved for contact   [ ] Approved to engage   [ ] Not selected
- Owner signature: ______________________ Date: ______________
- Access to be shared (only after approval; see `13`): ______________________

---

## C. Short discovery and selection checklist

Details live elsewhere; do not repeat the research here. Sources and how to verify: `16-independent-reviewer-discovery.md` (sections 4-6, 9, 10). Selection and access rules: `13-reviewer-selection-and-access-checklists.md`.

- [ ] **Three candidates for Reviewer A:** use the sources in `16` section 4 and its comparison table; record each in a copy of section A. Treat the organisations in `16` section 5 as starting points to evaluate, not as recommendations.
- [ ] **Three candidates for Reviewer B:** same method with section B. `16` found no organisation verified for this role, so expect to look for named payment-security leads with checkable prior work.
- [ ] **Verify identity, credentials and references:** follow `16` section 6; record what you checked yourself under "Independently verified".
- [ ] **Check independence and conflicts:** obtain the written declaration in field 5 before anything else is shared.
- [ ] **Compare:** scope against the brief, methodology, written cost, written availability and retest, using the scoring matrix and `16` section 9.
- [ ] **Select two separate reviewers, preferably from different organisations** (`16` section 8). One firm is acceptable only with separately named leads, separate reports and separately priced scopes.
- [ ] **Get your own approval before any contact or access:** nobody is contacted and no access is shared until you sign field 11. The invitation drafts (`12`) remain unsent. Production testing is not authorised; no access to production, service-role keys, customer data or live payment credentials is ever given.
