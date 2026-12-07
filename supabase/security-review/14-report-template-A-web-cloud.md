# 14. Report template A: web and cloud security review

For the independent web/cloud reviewer. Copy this file, fill it in, and return it as your report. Delete nothing; write "none" or "not tested" where it applies. The implementation team's own results are a self-audit and are not evidence for your findings.

## Labels you must use

**Finding status** (every finding carries exactly one): **Confirmed** (you reproduced it) / **Probable** (strong evidence, not reproduced) / **Not reproduced** (you tried; it did not occur) / **Not tested** (you did not try).

**Test environment** (every test carries exactly one): **Local** (your machine, real components) / **Simulated** (a fake stands in for a real service) / **Staging** (a separate staging project approved by the owner) / **Production**. **Production testing is not authorised.** Mapping to the package's labels: Local = LOCAL, Simulated = SIMULATED, Staging = STAGING-VERIFIED, anything unobserved = UNVERIFIED.

**Severity:** Critical / High / Medium / Low / Informational, with your reasoning. Do not downgrade a frozen finding (START-HERE section 7) without reproducible evidence of your own.

## 1. Reviewer identity and relevant experience
Name or organisation, date, relevant experience (see `13-reviewer-selection-and-access-checklists.md`), any prior involvement with CCU (state "none" if none), and confirmation that you did not help write the code.

## 2. Scope and exclusions
In scope (tick or strike): premium gateway and service worker; private storage and policies; `get-asset-url` and entitlement; signed URL generation and expiry; CDN and browser caching; rate limiting; direct URL and storage bypass; GitHub Pages and public Git history; case-collision remediation; iPhone and Android service-worker behaviour; staging migration and rollback design. Exclusions you applied and why.

## 3. Exact commits inspected
Repository, branch, commit hashes (full 40 characters) you read and ran. Confirm that `63f285d` is an ancestor and that application code is unchanged (START-HERE section 1 commands). Record any discrepancy.

## 4. Testing environment
OS, Node, Deno versions, browsers and devices, network, whether any staging project was used. No production access.

## 5. Methodology
What you read, what you ran, what you tried to break (fuzzing, bypass attempts, cache probes), and how you chose them. List the documents you treated as claims to verify.

## 6. Findings by severity
One block per finding, ordered Critical to Informational.

| Field | Entry |
|---|---|
| ID and title | |
| Severity and reasoning | |
| Status | Confirmed / Probable / Not reproduced / Not tested |
| Environment of the test | Local / Simulated / Staging |
| Affected files and lines | |
| Description | |
| Impact and who can exploit it | |
| Relation to a frozen finding | F1-F8 or none |

## 7. Reproduction instructions
Numbered, exact, offline where possible: commands, inputs, expected result, observed result. Anything needing staging is marked and was run only with approval.

## 8. Evidence and screenshots
Logs, request/response captures (secrets redacted), screenshots, recordings. State the environment of each.

## 9. Code references
`path:line` at a named commit for every finding.

## 10. Recommended fixes
For each finding: the change, where, how to verify it, and whether it needs a database, function, storage or site change.

## 11. Items not tested
Everything you did not test, with the reason (for example no staging project, no real device).

## 12. Staging readiness verdict
Ready / Ready with conditions / Not ready. List what must be closed before the staging runbook (`06-staging-runbook.md`) is run.

## 13. Production readiness verdict
Ready / Ready with conditions / Not ready. Address explicitly: the 897 public files (F1), public Git history (F2), strict mode (F3), real-device behaviour (F6), and production bucket policy, signed-URL caching and revocation timing (F7).

## 14. Retest requirements
What must be re-run, by whom, on which commit, and in which environment, after fixes.

## Answers to the brief
Q1-Q12 from `brief-A-web-cloud-security.md`, one answer each, with the status label.

## Discrepancies with the implementation team's claims
List any, with evidence.
