# 10. Owner decisions: PENDING (none is implemented)

These are choices for the owner (Dr. Apoorva Chandra). The implementation team has **not changed behaviour, code, SQL or history** for any of them, and will not until the owner decides in writing. D1 and D2 are currently implemented as described in "Today"; D3 and D4 are approvals for actions that have not been taken. Reviewers are asked to comment on risk, not to decide.

| # | Decision | Status | Today (tested LOCAL/SIMULATED, never against real Razorpay) | Owner's answer |
|---|---|---|---|---|
| D1 | Does a **partial refund** change paid-through access? | **PENDING** | A partial refund is **recorded** (`refunded_paise`, status `partially_refunded`) and the administrators are **emailed**. It does **not** shorten access. Only a refund with status `processed` that reverses the payment removes that payment's month; reversals are de-duplicated by Razorpay's refund id and never end a newer paid month | not yet given |
| D2 | Does an **open dispute** pause access? | **PENDING** | A dispute (`payment.dispute.*`) is stored with its event history and the administrators are emailed on creation, `action_required` and loss. **Opening a dispute does not remove access.** A **lost** dispute reverses only its linked payment's month; a lost dispute is final and later conflicting events are flagged for a human | not yet given |
| D3 | **Razorpay isolation:** approve implementing the proposed server- and database-enforced test/live environment validation (finding F4) | **PENDING** | **Not implemented.** The design is written down in `09-razorpay-isolation-risk.md` (section 9.4). Today no database or runtime check compares the Razorpay key mode with the project, and Razorpay payment rows receive the default `Production` environment value | not yet given |
| D4 | **Git history:** choose whether to rewrite public history after considering its limits (options: accept the exposure, rewrite history, or move to a new private repository) | **PENDING** | **No rewrite has been done.** The 897 premium files and 42 deleted files stay in public history, reachable from existing clones, forks, old commits and PR refs. A rewrite cannot remove copies that already exist. Options and limits: `04-known-issues-and-exposure.md` and `../PREMIUM-HISTORY-REMEDIATION.md` | not yet given |

## Background the owner may want (facts, not a recommendation)

D1 options and consequences
- **Keep (partial refund never changes access).** Simple; matches the no-voluntary-refund policy, because a partial refund is something the provider or law required, not a product action. Risk: a large partial refund still leaves a full month of access.
- **Shorten in proportion to the refunded share.** Fairer to the arithmetic; needs a rule (pro-rata by days, rounding, a minimum), changes the ledger replay, and can cause surprise lock-outs and support load.
- **Shorten only above a threshold, or require an administrator's written decision per case.** Fewer surprises; more manual work; the audit trail already supports reasons of 10+ characters.

D2 options and consequences
- **Keep (an open dispute never pauses access).** The person keeps service until the dispute is lost. Risk: a fraudulent chargeback user keeps access during the dispute window.
- **Pause when a dispute opens, restore when it is won or closed in the merchant's favour.** Reduces fraud exposure; risks locking out legitimate customers, needs a "paused" state in the entitlement and clear mapping of Razorpay's dispute states (created, under review, action required, won, lost, closed), and interacts with the ledger and with an active mandate.
- **Pause only at `action_required` (the merchant has not responded) or on administrator action.** A middle path; still needs a pause/resume mechanism.

D3 option and consequence
- **Approve the proposed design (reviewed first).** Closes the F4 gap in the database and server, so test keys cannot write into a production ledger. Needs a reviewed SQL and function change with its own tests, and a staging run before any production use. **Do not approve before the payment reviewer's comments.**
- **Decline or defer.** No change; the gap stays open and live payments stay blocked (F4, F5, F8).

D4 options and consequences
- **Accept the exposure.** No change; the files stay public in history. Only sensible if the files are not considered secret or are rotated or replaced.
- **Rewrite public history.** Removes the files from the repository's refs, but cannot remove existing clones, forks, caches or archives; forces everyone to re-clone; needs coordination and a separate approval for the exact operation.
- **New private repository.** Moves future work to a private repository; the old public repository and its history still exist unless separately handled.

D1 and D2: either change touches the SQL ledger functions and the entitlement calculation, and the existing tests pin today's behaviour (`tests/db/reversals.test.mjs`, `reversal-integrity.test.mjs`: partial refund (7), dispute created/won/lost (8, 9)). A change must therefore be a deliberate, reviewed edit with new tests, and the legal terms (`legal/subscription.html`) must stay consistent with the chosen behaviour.

## What happens next

Nothing, until the owner answers. The payment reviewer (brief B) is asked to review the current behaviour and the options above for correctness and abuse risk, and to say which option they would regard as safest. The web/cloud reviewer is asked for the history-exposure risk (D4). The owner decides; no code, SQL or history is changed for D1, D2, D3 or D4 before that.
