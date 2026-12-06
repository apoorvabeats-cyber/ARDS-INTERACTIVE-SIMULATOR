# 13. Reviewer selection checklist and access checklist

Written by the implementation team for the owner. Nothing here has been acted on: no reviewer has been contacted, no account created, no access granted.

## Part 1: Selection checklist

**Independence (both reviewers)**
- [ ] Did not write, review or contribute to any CCU code, SQL, payment logic or documents.
- [ ] Has no financial or personal interest in the outcome beyond the engagement.
- [ ] Will state any prior involvement in writing.
- [ ] Is a security assessor, not a generic developer review. A generic code review does not qualify as an independent security assessment.
- [ ] The web/cloud reviewer and the payment reviewer are two separate engagements (one person rarely covers both well).

**Reviewer A: web and cloud security.** Ask for **demonstrated** experience (past reports, public work or references), not a claim:
- [ ] Application security and penetration testing.
- [ ] Supabase and PostgreSQL row-level security.
- [ ] Deno and serverless Edge Functions.
- [ ] Object storage and signed URLs.
- [ ] Service workers and browser security.
- [ ] CDN caching and authorization.
- [ ] Git repository and deployment security (including public history exposure).

**Reviewer B: payment architecture and subscription security.** Ask for **demonstrated** experience:
- [ ] Payment gateway architecture.
- [ ] Razorpay integrations.
- [ ] Apple In-App Purchase verification (StoreKit 2, App Store Server API and notifications).
- [ ] Google Play Billing (subscriptions v2, acknowledgement, real-time notifications).
- [ ] Subscription lifecycle management.
- [ ] Payment ledger integrity and reconciliation.
- [ ] Refunds, chargebacks and webhook security.
- [ ] Database transaction and migration safety on live data.

**Before accepting a reviewer**
- [ ] Scope, exclusions, timeline and fee agreed in writing by the owner.
- [ ] Confidentiality terms agreed, if wanted.
- [ ] The reviewer confirms they will use the report template and the labels in it.
- [ ] The reviewer understands the findings register (START-HERE section 7) is frozen: only their own reproducible evidence can change a severity.

## Part 2: Access checklist

**Allowed (after the owner approves each reviewer)**
- [ ] Read-only access to the public repository (it is public; no write access, no collaborator invitation with write).
- [ ] Exact references given: repository, branch `feature/ccu-premium-content-protection`, application code `63f285d`, the reference tip and the final tip named in `START-HERE.md`, PR #59 and PR #60 heads.
- [ ] `START-HERE.md` (and the PDF), the reviewer's own brief, the reproduction commands (all offline), and this review documentation.

**Never provided**
- [ ] No production credentials, production database or production Supabase project access.
- [ ] No service-role keys, JWT secrets or database passwords.
- [ ] No real customer data (names, emails, payments, entitlements).
- [ ] No live payment credentials (Razorpay live key, Apple or Google production credentials, webhook secrets).
- [ ] No credentials in chat, email, issues, pull requests or files.

**Staging (future, separately approved by the owner in writing)**
- [ ] A separate staging Supabase project and staging site owned by the owner; never the production project.
- [ ] Staging-only credentials, supplied through a secret store, revocable, deleted after the review.
- [ ] Provider test or sandbox credentials only (Razorpay test mode, Apple Sandbox, Google licence testers), never live.
- [ ] Production testing is not authorised under any approval in this document.

**Process rules**
- [ ] Do not create accounts or grant access automatically; the owner does it.
- [ ] Do not send invitations or contact reviewers without the owner's approval (drafts: `12-reviewer-invitation-drafts.md`).
- [ ] The reviewer reports anything that looks like an exposed secret to the owner privately and does not copy it.
- [ ] The legacy upload tools and the old manual workflow are never run (see START-HERE section 5).
