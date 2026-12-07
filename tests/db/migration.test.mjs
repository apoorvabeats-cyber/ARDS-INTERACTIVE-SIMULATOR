// Migration safety, on a database shaped like production TODAY (before this change): existing data is kept and brought into the ledger, a duplicate-row problem aborts
// with nothing changed, running it twice is harmless, and nothing is dropped.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { legacyDb, migrationSql, stopServer } from './harness.mjs';
import { addMonth, PRICE } from './support.mjs';
after(stopServer);
const DAY = 864e5;
const tables = (db) => db.q(`select table_name from information_schema.tables where table_schema='public' order by 1`).then((r) => r.map((x) => x.table_name));
const run = async (db, sql) => { const c = await db.pool.connect(); try { await c.query(sql); } finally { c.release(); } };      // one multi-statement query = one implicit transaction

test('existing production rows are kept; captured payments enter the ledger (including one the old code never applied); refunded ones do not count', async () => {
  const db = await legacyDb(); const [a, b] = [await db.user(), await db.user()];
  const pay = (u, id, daysAgo, status, refunded = 0) => db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, created_at, updated_at)
      values ($1,$1,'razorpay',$2,'order_'||$2,$3,$4,'CCU_MONTHLY','order_'||$2,'captured',$5, now() - ($6 || ' days')::interval, now() - ($6 || ' days')::interval)`, [u, id, PRICE, status, refunded, String(daysAgo)]);
  await pay(a, 'pay_a1', 10, 'captured'); await pay(a, 'pay_a2', 5, 'captured');                       // user A paid twice; the old code left a 30-day row
  await pay(b, 'pay_b1', 3, 'refunded', PRICE);                                                         // user B paid and was refunded
  await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, auto_renew_status, expiry_date, verification_status)
              values ($1,$1,'web','CCU_MONTHLY','order_pay_a1','active','none',false, now() + interval '20 days','verified')`, [a]);
  const before = await tables(db);
  await run(db, migrationSql());
  const after_ = await tables(db);
  for (const t of before) assert.ok(after_.includes(t), 'no table was dropped: ' + t);
  assert.equal((await db.q(`select count(*)::int n from payment_transactions`))[0].n, 3, 'no payment row was removed');
  const ps = await db.q(`select payment_id, status from payment_periods order by captured_at`);
  assert.deepEqual(ps.map((x) => [x.payment_id, x.status]), [['pay_a1', 'valid'], ['pay_a2', 'valid'], ['pay_b1', 'reversed']]);
  const subA = (await db.q(`select expiry_date, subscription_status from user_subscriptions where user_id=$1 and platform='web'`, [a]))[0];
  assert.ok(Math.abs(new Date(subA.expiry_date).getTime() - (Date.now() + 20 * DAY)) < 60000, 'the paid-through date the account already had (+20 days) is PRESERVED: the migration does not overwrite an existing valid expiry');
  const rep = await db.q(`select category from ccu_migration_report where user_id=$1`, [a]);
  assert.ok(rep.some((x) => x.category === 'ledger_would_be_later_not_applied'), 'the report says the ledger would give a later date, and that it was NOT applied');
  assert.ok(rep.some((x) => x.category === 'unchanged'), 'the report lists the account as unchanged');
  assert.equal((await db.q(`select count(*)::int n from payment_periods where legacy`))[0].n, 3, 'the three legacy payments are in the ledger, marked legacy');
  assert.equal(subA.subscription_status, 'active');
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1`, [a]))[0].n, 1);
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where applied_at is null`))[0].n, 0);
  await db.close();
});

test('running the migration a second time changes nothing', async () => {
  const db = await legacyDb(); const u = await db.user();
  await db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status) values ($1,$1,'razorpay','pay_1','order_1',$2,'captured','CCU_MONTHLY','order_1','captured')`, [u, PRICE]);
  await run(db, migrationSql());
  const snap = async () => JSON.stringify({ p: await db.q(`select payment_id, status, period_start, period_end from payment_periods order by 1`), s: await db.q(`select user_id, expiry_date, version from user_subscriptions order by 1`), v: await db.q(`select version, price_paise from ccu_plan_versions order by 1`) });
  const first = await snap();
  await run(db, migrationSql());
  const second = JSON.parse(await snap()), f = JSON.parse(first);
  assert.deepEqual(second.p, f.p); assert.deepEqual(second.v, f.v);
  assert.equal(second.s[0].expiry_date, f.s[0].expiry_date);
  await db.close();
});

test('if one account already has two website subscription rows the migration refuses to run, with a clear message, and changes NOTHING', async () => {
  const db = await legacyDb(); const u = await db.user();
  // the old schema had no uniqueness on (user, platform): two rows is exactly the race the audit found
  for (const d of [10, 20]) await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, expiry_date) values ($1,$1,'web','CCU_MONTHLY','order_x' || $2,'active','none', now() + ($2 || ' days')::interval)`, [u, String(d)]);
  const before = await tables(db);
  await assert.rejects(() => run(db, migrationSql()), /more than one row for the same user and platform/);
  assert.deepEqual(await tables(db), before, 'no new table was created: the failed run was rolled back');
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1`, [u]))[0].n, 2, 'and no row was touched');
  await db.close();
});

test('the migration is additive: it never drops a table, column, or policy that existed', async () => {
  const db = await legacyDb();
  const cols = async () => (await db.q(`select table_name||'.'||column_name c from information_schema.columns where table_schema='public'`)).map((x) => x.c);
  const before = await cols();
  await run(db, migrationSql());
  const after_ = new Set(await cols());
  for (const c of before) assert.ok(after_.has(c), 'column kept: ' + c);
  const sql = migrationSql();
  assert.ok(!/\bdrop\s+(table|column)\b/i.test(sql), 'the script contains no DROP TABLE / DROP COLUMN');
  const code = sql.replace(/--.*$/gm, '');
  assert.ok(!/^\s*truncate\b/im.test(code) && !/\bdelete\s+from\b/i.test(code), 'and no TRUNCATE or DELETE FROM statement');
  await db.close();
});
