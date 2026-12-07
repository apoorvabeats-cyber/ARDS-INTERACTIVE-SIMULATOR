// The SQL in supabase/MIGRATION-payment-integrity.md is part of the procedure people will run on production: every block must run, on the right side of the migration, and say what the page says.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { legacyDb, migrationSql, stopServer } from './harness.mjs';
import { PRICE } from './support.mjs';
after(stopServer);
const DOC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../supabase/MIGRATION-payment-integrity.md'), 'utf8');
const block = (name) => { const m = DOC.match(new RegExp('```sql ' + name + '\\n([\\s\\S]*?)```')); assert.ok(m, 'the page has a "' + name + '" SQL block'); return m[1]; };
const run = async (db, sql) => { const c = await db.pool.connect(); try { return await c.query(sql); } finally { c.release(); } };
const DAY = 864e5;

async function seed(db) {
  const a = await db.user(), b = await db.user(), c = await db.user();
  const pay = (u, id, order, daysAgo, status = 'captured', refunded = 0) => db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, created_at, updated_at)
      values ($1,$1,'razorpay',$2,$3,$4,$5,'CCU_MONTHLY',$3,'captured',$6, now() - ($7 || ' days')::interval, now() - ($7 || ' days')::interval)`, [u, id, order, PRICE, status, refunded, String(daysAgo)]);
  await pay(a, 'pay_docA1xxxxxxxx', 'sub_DocAAAAAAAAAAAA', 33); await pay(a, 'pay_docA2xxxxxxxx', 'sub_DocAAAAAAAAAAAA', 3);
  await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, auto_renew_status, expiry_date, verification_status) values ($1,$1,'web','CCU_MONTHLY','sub_DocAAAAAAAAAAAA','active','active',true, now() + interval '27 days','verified')`, [a]);
  await pay(b, 'pay_docB1xxxxxxxx', 'order_docB1', 5, 'refunded', PRICE);                                  // refunded in the old schema: no provider refund id
  await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, auto_renew_status, expiry_date, verification_status) values ($1,$1,'web','CCU_MONTHLY','order_docB1','active','none',false, now() + interval '25 days','verified')`, [b]);
  await pay(c, 'pay_docC1xxxxxxxx', 'order_docC1', 2);                                                     // captured but never applied: no subscription row
  return { a, b, c };
}

test('the preview and backup SQL in the migration page run BEFORE the migration, change nothing, and say what the page says', async () => {
  const db = await legacyDb(); const { a, c } = await seed(db);
  assert.equal((await run(db, block('preview-abort'))).rows.length, 0, 'no account would stop the migration');
  const accts = (await run(db, block('preview-accounts'))).rows; const A = accts.find((r) => r.user_id === a);
  assert.equal(Number(A.payments), 2); assert.equal(Number(A.renewal_payments), 2);
  const mand = (await run(db, block('preview-mandates'))).rows; assert.ok(mand.some((r) => r.ref === 'sub_DocAAAAAAAAAAAA' && Number(r.accounts) === 1));
  const pw = (await run(db, block('preview-payments-without-access'))).rows; assert.deepEqual(pw.map((r) => r.user_id), [c], 'the captured, never-applied payment is listed');
  const bk = await run(db, block('backup')); const counts = bk.rows ?? bk[bk.length - 1].rows;
  for (const r of counts) assert.equal(Number(r.live), Number(r.copy), 'the logical copy has every row: ' + r.t);
  await run(db, block('backup'));                                                                           // and it can be re-run
  assert.equal((await db.q(`select count(*)::int n from payment_transactions`))[0].n, 4, 'nothing was changed by previewing');
  // the abort check finds a duplicate row (the legacy schema allows it)
  const d = await db.user();
  for (const n of [1, 2]) await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, expiry_date) values ($1,$1,'web','CCU_MONTHLY','order_dup'||$2,'active','none', now() + interval '3 days')`, [d, String(n)]);
  assert.deepEqual((await run(db, block('preview-abort'))).rows.map((r) => r.user_id), [d]);
  await db.close();
});

test('after the migration the comparison, mandate and reversal reports run and show what the page says they show', async () => {
  const db = await legacyDb(); const { a, b, c } = await seed(db);
  await run(db, migrationSql());
  const cmp = (await run(db, block('compare'))).rows;
  assert.ok(!cmp.some((r) => r.category === 'shortened'), 'nobody was shortened');
  assert.ok(cmp.some((r) => r.user_id === b && r.category === 'shortening_proposed_needs_review'), 'the refunded-but-active account is proposed for review, not shortened');
  assert.ok(cmp.some((r) => r.user_id === c && r.category === 'extended'), 'the never-applied captured payment now gives access, and says so');
  assert.ok(cmp.some((r) => r.user_id === a && r.category === 'mandate_requires_reconciliation'));
  const raw = (await run(db, block('compare-raw'))).rows; const ra = raw.find((r) => r.user_id === a); assert.equal(ra.change?.milliseconds ?? ra.change?.seconds ?? 0, 0, 'account A: no change in expiry');
  const mr = (await run(db, block('mandate-report'))).rows; assert.equal(mr.length, 1); assert.equal(mr[0].provider_ref, 'sub_DocAAAAAAAAAAAA'); assert.equal(mr[0].reconcile_required, true);
  const rr = (await run(db, block('reversal-report'))).rows; assert.ok(rr.some((r) => r.user_id === b && Number(r.reversal_records) === 0), 'the legacy refund with no provider refund id is listed');
  // the one-account repair block is valid SQL (checked inside a rolled-back transaction)
  const c1 = await db.pool.connect();
  try { await c1.query('begin'); await c1.query(block('repair-one-account').replace(":'user_id'", `'${a}'`)); } finally { await c1.query('rollback'); c1.release(); }
  await db.close();
});
