# 12. Reviewer invitation drafts (NOT SENT)

**Status: drafts only.** No reviewer has been contacted, invited or given access. The owner decides whom to approach and sends (or approves sending) each message. Square brackets are placeholders for the owner to fill in. Never put a credential, key or customer data in an invitation.

Both drafts describe the work as an **independent** review of an **implementation-team self-audit**. A review by a person who helped write the code does not qualify. See `13-reviewer-selection-and-access-checklists.md` for how to choose and for what access to give.

---

## Draft A: web and cloud security reviewer

**Subject:** Independent security review request: premium content protection (Critical Care Universe)

Dear [name],

I am looking for an independent web and cloud security review of a premium-content protection design for a static site on GitHub Pages with a Supabase backend. The implementation team has audited its own work; that audit is not independent, and I would like you to inspect the actual code rather than approve our documents.

**What to review:** a service-worker gateway that only releases premium files to a signed-in, entitled user; a private Supabase Storage bucket; a Deno Edge Function (`get-asset-url`) that checks entitlement and mints short-lived signed URLs; rate limiting; CDN and browser caching; direct URL and storage bypass attempts; the public GitHub Pages copy and public Git history; case-colliding file names; iPhone and Android service-worker behaviour; and the staging migration and rollback design (not yet run).

**Where:** repository `apoorvabeats-cyber/ards-interactive-simulator`, branch `feature/ccu-premium-content-protection`. Application code under review is commit `63f285d`; start with `supabase/security-review/START-HERE.md` (exact commits, how to reproduce locally, and the findings register) and `supabase/security-review/brief-A-web-cloud-security.md`.

**Safety boundaries:** read-only repository access; no production access of any kind; no service-role keys; no real customer data; no live payment credentials. Anything on a staging project needs my separate written approval and staging-only credentials. Production testing is not authorised.

**Deliverable:** one written report with severity, reproduction steps, evidence, recommendations, and a verdict on readiness for staging and for production, using the template in `supabase/security-review/14-report-template-A-web-cloud.md`. Every finding labelled Confirmed, Probable, Not reproduced or Not tested.

**Practical:** [timeline], [fee or arrangement], [confidentiality terms if any]. Please tell me about any past involvement with this project or its authors.

Thank you,
Dr. Apoorva Chandra

---

## Draft B: payment architecture and subscription security reviewer

**Subject:** Independent security review request: Razorpay, Apple and Google subscription payments (Critical Care Universe)

Dear [name],

I am looking for an independent review of the payment and subscription design for a subscription product (Rs 580 per month, one plan, 15-minute trial). The implementation team has audited its own work; that audit is not independent. No provider sandbox test (Razorpay, Apple, Google) has been run, and no native billing app exists yet, so the review is of design and code.

**What to review:** pull requests #59 and #60; Razorpay order, subscription and webhook handling; the subscription ledger and reconciliation; duplicate and replay protection; refunds and chargebacks; Apple App Store transaction verification; Google Play purchase verification; purchase restoration; renewal and cancellation; entitlement preservation; migration and legacy payment reconciliation; webhook and notification security.

**Please look hardest at this:** Razorpay test/live isolation is not enforced by the database. Razorpay payment rows currently receive the default `Production` environment value. A production project configured with test credentials could accept test payments into its production ledger without detecting the mismatch. I would like you to determine the exact exploitability independently and recommend a database- or server-enforced correction (our proposed design is in `09-razorpay-isolation-risk.md`; it is not implemented).

**Where:** repository `apoorvabeats-cyber/ards-interactive-simulator`; PR #59 head `e7c29d9588a232188b57fc6a49ad34e1fc626050`, PR #60 head `e264a992ed597258ab9c6a58dfa0247ce06f2504`; start with `supabase/security-review/START-HERE.md` and `supabase/security-review/brief-B-payment-security.md`. Two policy decisions (partial refund, open dispute) are pending with me; I ask for your risk comments, not a decision.

**Safety boundaries:** read-only repository access; no production credentials or database; no service-role keys; no real customer data; no live payment credentials. Any later sandbox work needs my separate written approval and test credentials only. Production testing is not authorised.

**Deliverable:** one written payment security report with severity, reproduction steps, evidence, remediation, and a verdict on whether live payments are safe, using `supabase/security-review/15-report-template-B-payment.md`. Every finding labelled Confirmed, Probable, Not reproduced or Not tested.

**Practical:** [timeline], [fee or arrangement], [confidentiality terms if any]. Please tell me about any past involvement with this project or its authors.

Thank you,
Dr. Apoorva Chandra
