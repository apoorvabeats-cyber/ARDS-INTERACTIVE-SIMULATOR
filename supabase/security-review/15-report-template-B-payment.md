# 15. Report template B: payment architecture and subscription security review

For the independent payment reviewer. Copy this file, fill it in, and return it as your report. Delete nothing; write "none" or "not tested" where it applies. The implementation team's own results are a self-audit and are not evidence for your findings. No provider sandbox test has been run by anyone.

## Labels you must use

**Finding status** (exactly one per finding): **Confirmed** (you reproduced it) / **Probable** / **Not reproduced** / **Not tested**.

**Test environment** (exactly one per test): **Local** / **Simulated** (a fake Razorpay, Apple or Google stands in) / **Staging** (separate approved staging project with test or sandbox credentials only) / **Production**. **Production testing is not authorised.** No live payment, no live credentials. Mapping to the package labels: Local = LOCAL, Simulated = SIMULATED, Staging = STAGING-VERIFIED, unobserved = UNVERIFIED.

**Severity:** Critical / High / Medium / Low / Informational, with reasoning. Do not downgrade a frozen finding (START-HERE section 7) without reproducible evidence of your own.

## 1. Reviewer identity and relevant experience
Name or organisation, date, relevant experience (see `13-reviewer-selection-and-access-checklists.md`), any prior involvement with CCU, confirmation you did not help write the code.

## 2. Scope and exclusions
In scope (tick or strike): PR #59 and PR #60; Razorpay processing; test/live environment isolation; subscription ledger and reconciliation; duplicate and replay protection; refunds and chargebacks; Apple receipt and transaction verification; Google Play purchase verification; purchase restoration; renewal and cancellation; entitlement preservation; migration and legacy payment reconciliation; webhook security and notification delivery. Exclusions applied and why. D1 and D2 are the owner's to decide: comment on risk only.

## 3. Exact commits inspected
Full hashes of PR #59 head, PR #60 head and the branch you read. Verify them against GitHub and record any difference.

## 4. Testing environment
OS, Node, Deno, PostgreSQL versions; whether any staging project or provider test credentials were used (only with the owner's written approval).

## 5. Methodology
What you read, ran, and tried to break (replayed webhooks, duplicated orders, out-of-order events, forged signatures, mode-mismatched keys). Claims you treated as hypotheses.

## 6. Findings by severity

| Field | Entry |
|---|---|
| ID and title | |
| Severity and reasoning | |
| Status | Confirmed / Probable / Not reproduced / Not tested |
| Environment of the test | Local / Simulated / Staging |
| Affected files, functions, SQL | |
| Description | |
| Financial or entitlement impact | |
| Relation to a frozen finding | F1-F8 or none |

## 6a. Required: Razorpay test/live isolation (frozen finding F4)
Razorpay test/live isolation is not enforced by the database. Razorpay payment rows currently receive the default Production environment value. A production project configured with test credentials could accept test payments into its production ledger without detecting the mismatch. State, with your own evidence: exact exploitability (preconditions, who can trigger it, what is written to the ledger and entitlements), whether it can happen through webhooks, orders or both, how it would be detected, and a database- or server-enforced correction. Comment on the design in `09-razorpay-isolation-risk.md`. Do not implement it.

## 7. Reproduction instructions
Numbered, exact, with inputs, expected and observed results. Anything needing staging is marked.

## 8. Evidence and screenshots
Logs, redacted payloads, query output, screenshots. State the environment of each. Never include a real secret or customer data.

## 9. Code references
`path:line` at a named commit for every finding.

## 10. Recommended fixes
Per finding: the change, the layer (database, function, webhook, client), and how to verify it.

## 11. Items not tested
Everything not tested and why (for example no sandbox run, no native billing app, no real notification delivery).

## 12. Staging readiness verdict
Ready / Ready with conditions / Not ready, and what must close first.

## 13. Production readiness verdict (are live payments safe?)
Safe / Safe with conditions / Not safe. Address explicitly: F4 isolation, F5 no provider sandbox tests, F8 no native billing app.

## 14. Retest requirements
What must be re-run, by whom, on which commit, in which environment.

## Answers to the brief
The review topics in `brief-B-payment-security.md`, one answer each, with the status label.

## Opinions on pending owner decisions
D1 (partial refund) and D2 (open dispute): risks and which option you regard as safest. D3 (Razorpay isolation approval) and D4 (Git history) are noted in `10-owner-decisions-pending.md`. You do not decide any of them.

## Discrepancies with the implementation team's claims
List any, with evidence.
