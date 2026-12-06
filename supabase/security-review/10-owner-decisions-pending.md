# 10. Owner decisions: PENDING (neither is implemented)

These are policy choices for the owner (Dr. Apoorva Chandra). The implementation team has **not changed behaviour** for either, and will not until the owner decides in writing. Both are currently implemented as described in "Today". Reviewers are asked to comment on risk, not to decide.

| # | Decision | Status | Today (tested LOCAL/SIMULATED, never against real Razorpay) | Owner's answer |
|---|---|---|---|---|
| D1 | Does a **partial refund** change paid-through access? | **PENDING** | A partial refund is **recorded** (`refunded_paise`, status `partially_refunded`) and the administrators are **emailed**. It does **not** shorten access. Only a refund with status `processed` that reverses the payment removes that payment's month; reversals are de-duplicated by Razorpay's refund id and never end a newer paid month | not yet given |
| D2 | Does an **open dispute** pause access? | **PENDING** | A dispute (`payment.dispute.*`) is stored with its event history and the administrators are emailed on creation, `action_required` and loss. **Opening a dispute does not remove access.** A **lost** dispute reverses only its linked payment's month; a lost dispute is final and later conflicting events are flagged for a human | not yet given |

## Background the owner may want (facts, not a recommendation)

D1 options and consequences
- **Keep (partial refund never changes access).** Simple; matches the no-voluntary-refund policy, because a partial refund is something the provider or law required, not a product action. Risk: a large partial refund still leaves a full month of access.
- **Shorten in proportion to the refunded share.** Fairer to the arithmetic; needs a rule (pro-rata by days, rounding, a minimum), changes the ledger replay, and can cause surprise lock-outs and support load.
- **Shorten only above a threshold, or require an administrator's written decision per case.** Fewer surprises; more manual work; the audit trail already supports reasons of 10+ characters.

D2 options and consequences
- **Keep (an open dispute never pauses access).** The person keeps service until the dispute is lost. Risk: a fraudulent chargeback user keeps access during the dispute window.
- **Pause when a dispute opens, restore when it is won or closed in the merchant's favour.** Reduces fraud exposure; risks locking out legitimate customers, needs a "paused" state in the entitlement and clear mapping of Razorpay's dispute states (created, under review, action required, won, lost, closed), and interacts with the ledger and with an active mandate.
- **Pause only at `action_required` (the merchant has not responded) or on administrator action.** A middle path; still needs a pause/resume mechanism.

Either change touches the SQL ledger functions and the entitlement calculation, and the existing tests pin today's behaviour (`tests/db/reversals.test.mjs`, `reversal-integrity.test.mjs`: partial refund (7), dispute created/won/lost (8, 9)). A change must therefore be a deliberate, reviewed edit with new tests, and the legal terms (`legal/subscription.html`) must stay consistent with the chosen behaviour.

## What happens next

Nothing, until the owner answers. The payment reviewer (brief B) is asked to review the current behaviour and the options above for correctness and abuse risk, and to say which option they would regard as safest. The owner decides; no code or SQL is changed for D1 or D2 before that.
