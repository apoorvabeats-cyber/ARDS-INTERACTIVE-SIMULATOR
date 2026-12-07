# Payment-integrity migration: what it does to production data, how to preview it, and how to recover

File: `supabase/sql/ccu-payment-integrity-migration.sql` (run it after `ccu-access-migration.sql`).

**Read this first.** This migration **rewrites existing rows** (payments, website subscriptions). It is idempotent (a rerun changes nothing, see "Rerun"), but it is **not automatically reversible**. There is no "down" script. The supported way back is **restoring the backup you take before running it** (section 3 and 8). The snapshot tables it creates let you *see* and *repair individual accounts*; they do not undo the migration as a whole. Nothing in it calls Razorpay, Google or Apple: it is SQL only.

Nothing described here has been run against production, Supabase, Razorpay, Google Play or the App Store. The tests in `tests/db` run this exact file on a throw-away PostgreSQL 17 with fake providers.

## 1. What it changes

### Existing tables and columns that are MODIFIED

| Table | Columns added | Existing rows changed |
|---|---|---|
| `user_subscriptions` | `version` | Every website (`platform = 'web'`) row of an account that has a payment is **recalculated** by `ccu_sync_web`: `subscription_status`, `mandate_status`, `auto_renew_status`, `expiry_date`, `grace_until`, `transaction_reference`, `verification_status = 'verified'`, `last_event_at`, `version` can change. `purchase_date` and `purchase_reference` (the Razorpay `sub_...` id) are kept. A row whose values would not change is not written. **The paid-through date and a running legacy grace period are preserved** (section 2.3). A new unique index allows one row per (account, platform). |
| `payment_transactions` | `kind`, `captured_at`, `captured_at_basis`, `captured_at_estimated`, `applied_at`, `apply_error`, `plan_version`, `store_price_micros`, `store_currency` | `kind` is set from the order id (`sub_...` with a payment = `renewal`, `sub_...` without = `subscription`, other gateways = `store`); `captured_at` / `captured_at_basis` / `captured_at_estimated` are filled (2.1); `applied_at` is set on rows that are in the ledger; **older open orders of the same account are changed to `payment_status = 'failed'`, `failure_reason = 'superseded_open_order'`** so the one-open-order-per-account index can be created. The trigger that maintains `updated_at` fires on every row touched, so `updated_at` of those rows is no longer their old value (the old value is in the snapshot). |
| `ccu_config` | none | A trigger now stops `plan_price_paise` being set to anything but the active plan version's price. No row is changed. |

### New tables

`ccu_migration_meta` (the time of the first run), `ccu_legacy_payment_snapshot` and `ccu_legacy_subscription_snapshot` (copies of the rows as they were **before any update**; the evidence for every estimate), `ccu_plan_versions` (version 1 = CCU_MONTHLY, 58000 paise), `payment_periods` (the ledger), `entitlement_floors` (the preserved paid-through dates), `payment_reversals`, `payment_disputes`, `payment_dispute_events`, `auto_renew_consents`, `payment_mandates`, `payment_mandate_events`, `store_periods` (Google Play / App Store orders). New views: `auto_renew_consent_status`, `ccu_migration_report`. All have row-level security on; browsers can read only their own ledger, consent and store rows.

### Indexes, constraints and triggers introduced

* `user_subscriptions_user_platform_uq` unique (user, platform).
* `payment_transactions_one_open_order_uq`: one open website order per account.
* `payment_mandates_one_open_uq`: one open mandate per account. `ccu_plan_versions_one_active_uq`: one active plan version. `entitlement_floors_one_active_uq`: one active floor per account.
* `payment_reversals`: `reversal_id` must look like a provider id (`rfnd_...` or `disp_...`), so a synthetic id cannot be recorded; **a deferred constraint trigger refuses any commit in which the amounts counted against one payment add up to more than the captured amount**.
* `store_periods` unique (platform, order id). Price-lock, consent-immutability and `updated_at` triggers.

### Safety check (the first statement)

If any account already has **two or more website rows** in `user_subscriptions` the migration stops with "more than one row for the same user and platform" **before changing anything**. Keep the row with the latest `expiry_date`, move the other aside, and run it again. Preview query `preview-abort` below finds them.

## 2. How the old data is brought in

### 2.1 Capture time of historical payments (and why it is not "now")

The old schema did not store when a payment was captured. The migration **copies every row into `ccu_legacy_payment_snapshot` before any update**, and computes every estimate from that copy. A live `updated_at` is never used (the migration's own updates change it). Each payment records where its time came from:

| `captured_at_basis` | Source | `captured_at_estimated` |
|---|---|---|
| `audit_log` | our server wrote a `payment_captured` audit row for this payment | false |
| `renewal_row_created` | an auto-renewal charge row is created by our server when the charge arrives | false |
| `order_updated_at` | an order-based payment: the row's last update, **capped at order time + 1 day** | **true** |
| `order_created_at` | a payment later refunded (its `updated_at` is the refund time) or with no better evidence: the order time | **true** |
| `row_created_at` | Google/Apple rows | **true** |

Historical payments are placed on the timeline at those times, in order. Twelve historical `sub_...` payments are twelve periods over the past twelve months, **not** twelve months starting at migration time. Estimated accounts are listed by the report (category `estimated_period`).

### 2.2 Mandates (auto-renewal)

The old schema kept the Razorpay subscription id on the website subscription row (`purchase_reference`) and on each renewal payment (`order_id`), but there was no mandate record. The migration creates one `payment_mandates` row per valid `sub_...` id (`^sub_[A-Za-z0-9]{6,40}$`), with the id and the owner copied exactly, `source = 'legacy_backfill'`:

| What the old row recorded | New status | `reconcile_required` |
|---|---|---|
| `mandate_status` active / pending / halted | the same | **yes** |
| `cancelled` | `cancelled` | no |
| anything else (none, empty, unknown) | **`unverified`** | **yes** |

No status is invented, and nothing is assumed active from an old id alone. An `unverified` mandate shows auto-renew **on** to the person only when there is evidence it was live (the old row's auto-renew flag, or a charge in the 62 days before the migration), so the cancel button exists. Other `sub_...` ids found only on charged renewal payments become `unverified` with evidence `recent_renewal` or `renewal_history_only`.

Whatever the status, the person has a way out: **cancelling stops every open mandate of the account at Razorpay** (a reference Razorpay does not know is **not** assumed cancelled: it stays listed for an administrator, because a wrong key or test/live mix-up looks the same; the person is told it needs review), and a new auto-renew checkout first reads the provider's status of any `unverified` mandate. An administrator can press **Reconcile migrated auto-renewals** (Admin > Fix a payment; it only reads Razorpay) which records the provider's real status; or use **Admin > Auto-renewals** to verify, cancel or (only after Razorpay said it does not know it) close one mandate at a time with a written reason. **A mandate the provider still shows as active must be reconciled or cancelled before go-live; nothing here proves what Razorpay will do with it.**

### 2.3 Existing expiry and grace

For every account that had a website row with an expiry, the migration creates an **entitlement floor** = the paid-through date the account had (operator adjustments included). The ledger can only **extend** beyond it: new payments chain after it. It is never lowered by the migration. It is lowered only (a) by a **verified full reversal** of a payment made before the migration, by exactly the part of the chain that payment supplied (a difference under 3 days is rounding between the old 30-day rule and calendar months and changes nothing), recorded in the audit log and alerted to the administrators, or (b) by an administrator's written decision (`floor_void`, reason of 10+ characters, audited).

A legacy `in_grace` row keeps its original `grace_until` if that is still in the future. No new grace is created for anyone: a failed website renewal still grants nothing.

A fully refunded payment on a row the old code never ended is **not** silently shortened: the report lists it as `shortening_proposed_needs_review`.

### 2.4 Duplicates

* Two website rows for one account: the migration refuses to run (section 1).
* The same `sub_...` id on two accounts' payments: **one** mandate is created (the first); the other account is listed as `duplicate_mandate_reference` for a human to resolve.
* A duplicate refund event or webhook: counted once, by the provider's refund id.

### 2.5 Rerun

Every statement is idempotent: tables `if not exists`, inserts `on conflict do nothing`, the snapshot keeps the first run's copy and its time, the recalculation writes only rows whose values change. A second and third run leave periods, floors, mandates, subscription rows (including `version`) and the snapshot byte-identical (tested). A rerun does **not** undo a reconciliation or an administrator's decision.

### 2.6 What cannot be rolled back automatically

* The `payment_transactions` rows touched (`kind`, `captured_at*`, `applied_at`, superseded orders, and their `updated_at`).
* The recalculated `user_subscriptions` rows (status, dates, mandate/auto-renew flags, `version`).
* Anything that happens **after** the run: new payments, webhooks, cancellations, reconciliations, administrator decisions. Restoring a backup removes those from the database (payments themselves remain at Razorpay and can be re-applied from the reconcile list).
* Anything done at a provider. The migration does none.

## 3. Pre-migration backup checklist

- [ ] A Supabase backup / point-in-time recovery point exists and its time is written down here: ______ (Supabase > Database > Backups). **This is the rollback.**
- [ ] A logical copy of the tables the migration modifies (SQL `backup` below) is created in its own schema and its row counts match.
- [ ] The preview queries ran; `preview-abort` returns no rows.
- [ ] The migration ran **on a staging copy** (section 4) and the reports were reviewed by a person.
- [ ] No Edge Function from this branch is deployed yet; the old functions are still serving.
- [ ] A maintenance window: the payment webhooks (Razorpay) are retried by the provider, but do not run it while a checkout is being tested.
- [ ] The Razorpay dashboard is open to check any `unverified` mandate afterwards.
- [ ] Someone other than the person who wrote the migration has read sections 1 and 2.

```sql backup
-- A logical copy, in its own schema, of what the migration modifies. Read-only on the live tables.
create schema if not exists ccu_backup_pre_integrity;
create table if not exists ccu_backup_pre_integrity.user_subscriptions     as table public.user_subscriptions;
create table if not exists ccu_backup_pre_integrity.payment_transactions   as table public.payment_transactions;
create table if not exists ccu_backup_pre_integrity.ccu_config             as table public.ccu_config;
select 'user_subscriptions' as t, (select count(*) from public.user_subscriptions) as live, (select count(*) from ccu_backup_pre_integrity.user_subscriptions) as copy
union all select 'payment_transactions', (select count(*) from public.payment_transactions), (select count(*) from ccu_backup_pre_integrity.payment_transactions);
```

## 4. Staging-copy procedure

1. Create a staging Supabase project (or a local PostgreSQL) and restore the production backup into it. **Never point the staging copy at the production Razorpay or Edge Functions.**
2. Run `ccu-access-migration.sql` if the restore predates it, then run the **preview queries** (section 5) and keep the output.
3. Run `ccu-payment-integrity-migration.sql` once. Run it a second time and confirm the reports below do not change.
4. Run the **comparison query** and the **mandate** and **reversal** reports (sections 6, 7). A person reads every row in `shortened`, `shortening_proposed_needs_review`, `extended`, `mandate_requires_reconciliation`, `duplicate_mandate_reference`.
5. Decide, in writing, each account that needs a decision. Only then plan the production window.

## 5. Read-only preview (before the migration; touches nothing)

```sql preview-abort
-- Accounts that would make the migration stop (more than one website row). Must return no rows.
select user_id, platform, count(*) as rows_for_account, max(expiry_date) as latest_expiry
  from public.user_subscriptions where user_id is not null group by user_id, platform having count(*) > 1;
```

```sql preview-accounts
-- Every website account: what it has now and how many historical payments will enter the ledger.
select s.user_id, s.subscription_status, s.expiry_date, s.grace_until, s.mandate_status, s.auto_renew_status, s.purchase_reference,
       (select count(*) from public.payment_transactions t where t.user_id = s.user_id and t.gateway = 'razorpay' and t.transaction_id is not null and t.payment_status in ('captured','partially_refunded','refunded')) as payments,
       (select count(*) from public.payment_transactions t where t.user_id = s.user_id and t.order_id like 'sub\_%' and t.transaction_id is not null) as renewal_payments,
       (select min(t.created_at) from public.payment_transactions t where t.user_id = s.user_id and t.transaction_id is not null) as first_payment,
       (select max(t.created_at) from public.payment_transactions t where t.user_id = s.user_id and t.transaction_id is not null) as last_payment
  from public.user_subscriptions s where s.platform = 'web' order by payments desc;
```

```sql preview-mandates
-- Which Razorpay subscription ids will become mandates, and which would be shared by two accounts.
select ref, count(distinct user_id) as accounts, array_agg(distinct user_id) as user_ids
  from (select order_id as ref, user_id from public.payment_transactions where gateway = 'razorpay' and order_id ~ '^sub_[A-Za-z0-9]{6,40}$' and transaction_id is not null
        union select purchase_reference, user_id from public.user_subscriptions where platform = 'web' and purchase_reference ~ '^sub_[A-Za-z0-9]{6,40}$') x
 group by ref order by accounts desc, ref;
```

```sql preview-payments-without-access
-- Captured payments that were never applied to a subscription row (the migration will start giving access for these).
select t.user_id, t.transaction_id, t.created_at, t.payment_status
  from public.payment_transactions t left join public.user_subscriptions s on s.user_id = t.user_id and s.platform = 'web'
 where t.gateway = 'razorpay' and t.transaction_id is not null and t.payment_status = 'captured' and s.id is null;
```

## 6. Before-and-after entitlement comparison (after the migration)

The migration report compares every account with the snapshot taken **before** anything changed. Categories: `extended`, `shortened`, `unchanged`, `estimated_period`, `mandate_requires_reconciliation`, `legacy_grace_preserved`, `shortening_proposed_needs_review`, `ledger_would_be_later_not_applied`, `duplicate_mandate_reference`. **Any `shortened` row needs a documented reason before go-live.** The migration is designed to produce none; if one appears, stop.

```sql compare
select r.user_id, r.category, r.old_expiry, r.new_expiry, r.detail
  from public.ccu_migration_report r
 order by case r.category when 'shortened' then 0 when 'shortening_proposed_needs_review' then 1 when 'extended' then 2 when 'mandate_requires_reconciliation' then 3 when 'duplicate_mandate_reference' then 4 else 5 end, r.user_id;
```

```sql compare-raw
-- The same comparison without the view: every account's expiry and status before (snapshot) and after.
select sn.user_id, (sn.row_data ->> 'subscription_status') as status_before, (sn.row_data ->> 'expiry_date')::timestamptz as expiry_before,
       s.subscription_status as status_after, s.expiry_date as expiry_after,
       s.expiry_date - (sn.row_data ->> 'expiry_date')::timestamptz as change
  from public.ccu_legacy_subscription_snapshot sn left join public.user_subscriptions s on s.id = sn.sub_id
 where sn.platform = 'web' order by change nulls first;
```

## 7. Reconciliation reports

```sql mandate-report
-- Every mandate the migration reconstructed, what the person sees, and what is still unverified.
select m.provider_ref, m.user_id, m.status, m.provider_status, m.evidence, m.source, m.reconcile_required, m.reconciled_at,
       s.auto_renew_status as shown_auto_renew, s.expiry_date
  from public.payment_mandates m left join public.user_subscriptions s on s.user_id = m.user_id and s.platform = 'web'
 where m.source = 'legacy_backfill' order by m.reconcile_required desc, m.status, m.created_at;
```

For each row with `reconcile_required`: Admin > **Reconcile migrated auto-renewals** reads the provider's status and records it. Open the Razorpay dashboard for any that stay `unverified` or `active`.

```sql reversal-report
-- Payments whose refunded amount and counted reversals disagree, any capped (over-captured) refund, and legacy refunds that have no provider refund id.
select t.transaction_id, t.user_id, t.amount_paise, t.payment_status, t.refunded_paise,
       coalesce(sum(r.counted_paise), 0) as counted, count(r.id) as reversal_records, coalesce(bool_or(r.over_capture), false) as over_capture
  from public.payment_transactions t left join public.payment_reversals r on r.gateway = t.gateway and r.payment_id = t.transaction_id
 where t.gateway = 'razorpay' and t.transaction_id is not null and (t.refunded_paise > 0 or r.id is not null)
 group by t.id having t.refunded_paise is distinct from coalesce(sum(r.counted_paise), 0) or coalesce(bool_or(r.over_capture), false)
 order by t.created_at;
```

Rows with `reversal_records = 0` are refunds recorded by the **old** code: they have no provider refund id here. Check them against Razorpay and, if a refund id is found, use Admin > Fix a payment > **Record the provider's refunds on this payment**, which records every refund Razorpay lists under its real `rfnd_` id (the same refund arriving later by webhook is then counted once).

## 8. Rollback and recovery

**There is no script that reverses this migration.**

1. **Before go-live (staging, or production before anyone depends on it):** restore the backup from section 3 (Supabase Dashboard > Database > Backups, or point-in-time recovery to the time written on the checklist). This returns every table to its earlier state, including the tables the migration modified.
2. **Edge Functions:** redeploy the previous versions. The old functions do not know the new tables and will fail against a restored database only if the *new* functions were left deployed: roll back both together.
3. **After go-live:** a restore **discards everything that happened after the backup** (new payments, cancellations, reconciliations). Payments still exist at Razorpay; re-apply them from the reconcile list. Prefer repairing individual accounts (4) over a restore.
4. **One account that is wrong** (needs the snapshot and a person's decision; it restores only these columns, not `updated_at` or `version`):

```sql repair-one-account
-- REVIEW BEFORE RUNNING. Replace :user_id. Restores the website subscription row's visible state from the snapshot taken before the migration.
update public.user_subscriptions s set
       subscription_status = sn.row_data ->> 'subscription_status', expiry_date = (sn.row_data ->> 'expiry_date')::timestamptz, grace_until = (sn.row_data ->> 'grace_until')::timestamptz,
       mandate_status = sn.row_data ->> 'mandate_status', auto_renew_status = (sn.row_data ->> 'auto_renew_status')::boolean, version = s.version + 1
  from public.ccu_legacy_subscription_snapshot sn
 where sn.sub_id = s.id and s.user_id = :'user_id' and s.platform = 'web';
```

   Then void its floor (Admin > **Stop preserving this account's pre-migration paid-through date**, with the reason) or the next recalculation will re-apply it.
5. The new tables can stay after a restore of data: nothing reads them until the new functions are deployed.

## 9. Native billing (Google Play and App Store)

`store_periods` records one row per store order (Google order id / Apple transaction id) with **the store's own expiry, price and currency** (never the website's 580 rupees). A refund, void or revocation reverses only its order; a newer valid order keeps access. An event older than the state already recorded changes nothing; a duplicate changes nothing and sends nothing. `autoRenew = false` from the store turns auto-renew off while access continues to the store's expiry. The store's expiry is used as given: there is no 30-day or calendar-month rule for stores.

**Google.** The amount paid, its currency and the purchase time come from `orders.get` for the order, not from the subscription's list price. When the order cannot be read the period is stored with **no price**, flagged `reconcile_required` with the reason, and shown on Admin > Auto-renewals; nothing is invented. A void or refund notice is confirmed against the order's own state before it reverses anything. A void for a purchase token no account has verified yet is stored in `store_pending_events` and applied when the token is bound to an account; if it is still waiting after 24 hours the administrators are alerted. **Apple.** Every signed value is verified (see README-access.md, Part 4). **Not verified:** none of this has run against real Google or Apple services. None of this has run against real Google Play or App Store sandboxes.

## 10. How it was tested

`cd tests/db && npm ci && npm test` (run as a normal user: PostgreSQL refuses to run as root). Files: `legacy-backfill.test.mjs` (historical payments 1/3/6/12, provenance, mandates, cancel and reconcile after the migration, expiry and grace preservation, rerun), `reversal-integrity.test.mjs` (single counting, partials, pending, early refund, over-capture, the database invariant), `store-billing.test.mjs` (fake Google and Apple on a real database), `migration-docs.test.mjs` (the SQL on this page runs and returns what it should), `apple-verification.test.mjs` (Apple verification with a generated certificate chain: wrong root, tampered, expired, wrong app, wrong environment, revoked, unavailable), `google-verification.test.mjs` (order-based price, void confirmed against the order, deferred voids), `mandate-admin.test.mjs` (the administrator workflow for unverified mandates: active, cancelled, not found, unavailable, failed cancellation, reasons, audit), plus the earlier suites. The admin page itself is tested by `python3 tests/admin-ui/browser.py` (real admin-access function, real PostgreSQL, fake Razorpay).
