// Scenarios 18-20 and the price lock: one monthly model, manual renewal, no free month for a failed renewal, locked price, audited narrow admin actions.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook, expiryOf, periods, payLate, buy, near, backdate, PRICE, addMonth } from './support.mjs';
import { addMonthUtc, extendExpiry, validProviderPeriod } from '../../supabase/functions/_shared/payments.mjs';
import { CONSENT_VERSION, TERMS_VERSION } from '../../supabase/functions/_shared/policy.mjs';
after(stopServer);
const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const AR = { auto_renew_consent: true, consent_version: CONSENT_VERSION, terms_version: TERMS_VERSION };
const T = (s) => Date.parse(s);
const co = (w, u, mode, body = {}) => w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode, body });
const ms = (d) => new Date(d).getTime();

test('18. one monthly model: SQL and JavaScript agree on what "one month" is, and it is a calendar month, not 30 days', async () => {
  const { db } = await setup();
  const cases = [['2026-01-31T10:00:00Z', '2026-02-28T10:00:00Z'], ['2028-01-31T10:00:00Z', '2028-02-29T10:00:00Z'], ['2026-12-06T08:30:00Z', '2027-01-06T08:30:00Z'], ['2026-03-31T00:00:00Z', '2026-04-30T00:00:00Z'], ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'], ['2026-12-31T23:59:59Z', '2027-01-31T23:59:59Z']];
  for (const [from, to] of cases) {
    assert.equal(addMonthUtc(T(from)), T(to), 'JS ' + from);
    assert.equal(ms((await db.q(`select ccu_add_month($1::timestamptz) t`, [from]))[0].t), T(to), 'SQL ' + from);
  }
  assert.equal(addMonthUtc(T('2026-01-01T00:00:00Z')) - T('2026-01-01T00:00:00Z'), 31 * 864e5, 'January is 31 days: a flat 30-day model would be wrong');
  assert.equal(addMonthUtc(T('2026-02-01T00:00:00Z')) - T('2026-02-01T00:00:00Z'), 28 * 864e5);
  // 400 pseudo-random instants, SQL against JS
  let x = 12345; const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  const ts = Array.from({ length: 400 }, () => new Date(T('2024-01-01T00:00:00Z') + Math.floor(rnd() * 6 * 365 * 864e5)).toISOString());
  const rows = await db.q(`select t, ccu_add_month(t::timestamptz) as m from unnest($1::text[]) t`, [ts]);
  for (const r of rows) assert.equal(ms(r.m), addMonthUtc(T(r.t)), r.t);
  // JS extendExpiry: a new month starts at the current expiry when it is still in the future, otherwise now
  const now = T('2026-12-06T12:00:00Z');
  assert.equal(extendExpiry(T('2027-01-01T00:00:00Z'), now), T('2027-02-01T00:00:00Z'));
  assert.equal(extendExpiry(T('2026-11-01T00:00:00Z'), now), T('2027-01-06T12:00:00Z'));
  await db.close();
});

test('18b. auto-renewal uses the PROVIDER\'s cycle dates: every charge starts exactly where the previous period ended (no gap), and an implausible provider period is not trusted', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'authenticated';
  const sec = (n) => Math.floor(n / 1000) * 1000;
  const start1 = sec(Date.now() - 5000), end1 = sec(addMonth(start1));
  const p1 = fp.state.charge(A, { start: start1, end: end1 });
  assert.deepEqual((await w.webhook(hook.subscriptionCharged(fp.state.subs[A], p1))).outcomes, ['applied']);
  let ps = await periods(db, u);
  assert.equal(ms(ps[0].period_start), start1); assert.equal(ms(ps[0].period_end), end1, 'the period ends exactly when the provider says the cycle ends');
  assert.equal(await expiryOf(db, u), end1);
  // cycle 2 (the provider's current_start is the previous current_end); cycle 3 across a short month
  const end2 = sec(addMonth(end1)); const p2 = fp.state.charge(A, { start: end1, end: end2 });
  await w.webhook(hook.subscriptionCharged(fp.state.subs[A], p2));
  ps = await periods(db, u);
  assert.equal(ms(ps[1].period_start), ms(ps[0].period_end), 'no gap between a successful charge and entitlement'); assert.equal(await expiryOf(db, u), end2);
  // an implausible period (45 days) is refused: the calendar month from where the previous period ended is used, and it is logged
  const p3 = fp.state.charge(A, { start: end2, end: end2 + 45 * 864e5 });
  await w.webhook(hook.subscriptionCharged(fp.state.subs[A], p3));
  ps = await periods(db, u);
  assert.equal(ms(ps[2].period_end), addMonth(end2), 'the model, not the bad number, decides');
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='provider_period_rejected'`))[0].n, 1);
  assert.equal(validProviderPeriod(100, 100 + 20 * 86400), null); assert.equal(validProviderPeriod(100, 50), null); assert.equal(validProviderPeriod(1.5, 99999999), null);
  assert.ok(validProviderPeriod(1700000000, 1700000000 + 31 * 86400));
  await db.close();
});

test('18c. a FAILED renewal grants nothing: no extension, no grace period, only a notice; the paid-through date is unchanged', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'authenticated';
  await w.webhook(hook.subscriptionCharged(fp.state.subs[A], fp.state.charge(A)));
  const exp = await expiryOf(db, u), n = (await periods(db, u)).length;
  fp.state.subs[A].status = 'pending';
  const r = await w.webhook(hook.subscription('pending', fp.state.subs[A]));
  assert.deepEqual(r.outcomes.sort(), ['mandate_pending', 'renewal_failed']);
  assert.equal(await expiryOf(db, u), exp); assert.equal((await periods(db, u)).length, n);
  assert.ok(w.sent.some((m) => m.kind === 'renewal_failed'));
  fp.state.subs[A].status = 'halted'; await w.webhook(hook.subscription('halted', fp.state.subs[A]));
  assert.equal(await expiryOf(db, u), exp);
  const row = (await db.q(`select grace_until, mandate_status, auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0];
  assert.equal(row.grace_until, null, 'no grace period exists on the web'); assert.equal(row.mandate_status, 'halted'); assert.equal(row.auto_renew_status, false);
  // a failed payment attempt on an order grants nothing either
  const u2 = await db.user(); const c = await co(w, u2, 'one_time'); const bad = fp.state.capture({ order_id: c.body.order_id, notes: { user_id: u2 } }); bad.status = 'failed';
  assert.deepEqual((await w.webhook(hook.paymentFailed(bad))).outcomes, ['failed_recorded']);
  assert.equal(await expiryOf(db, u2), null);
  const rej = await w.flow.settleRazorpayPayment(w.deps, { paymentId: bad.id, ref: c.body.order_id, kind: 'order', userId: u2, actor: 'verify-payment' });
  assert.equal(rej.ok, false); assert.equal(rej.status, 'failed');
  await db.close();
});

test('19. manual renewal BEFORE the current expiry adds its month after the paid-through date (nothing overlaps, nothing is lost); after expiry it starts now', async () => {
  const { db, fp, w, u } = await setup();
  const first = await buy(db, fp, w, u);
  const e1 = await expiryOf(db, u); near(assert, e1, addMonth(Date.now()));
  await db.q(`update payment_transactions set captured_at = now() - interval '5 minutes' where transaction_id=$1`, [first.paymentId]);       // the 2-minute guard has passed
  const second = await buy(db, fp, w, u);
  assert.equal(second.result.status, 'applied');
  assert.equal(await expiryOf(db, u), addMonth(e1) - (addMonth(e1) % 1) , 'the second month starts when the first ends');
  const ps = await periods(db, u); assert.equal(ms(ps[1].period_start), ms(ps[0].period_end));
  // after the access has ended: a new payment starts now, and the gap is not credited
  const u2 = await db.user(); const old = await payLate(db, fp, w, u2, { days: 90 });
  assert.ok((await expiryOf(db, u2)) < Date.now(), 'the old month has ended');
  assert.equal((await db.q(`select subscription_status from user_subscriptions where user_id=$1`, [u2]))[0].subscription_status, 'expired');
  await payLate(db, fp, w, u2); near(assert, await expiryOf(db, u2), addMonth(Date.now()));
  void old; await db.close();
});

test('price lock: the ₹580 price cannot be changed independently of the plan; a new plan version leaves existing subscribers\' renewals valid', async () => {
  const { db, fp, w, u } = await setup();
  assert.deepEqual(await db.rpc('ccu_active_plan'), { plan_id: 'CCU_MONTHLY', version: 1, price_paise: 58000 });
  await assert.rejects(() => db.q(`update ccu_config set plan_price_paise = 100 where id = 1`), /plan|price/i);
  assert.equal((await db.q(`select plan_price_paise from ccu_config where id=1`))[0].plan_price_paise, 58000);
  await db.q(`update ccu_config set plan_price_paise = 58000 where id = 1`);                                       // the current price is accepted
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'authenticated';          // a subscriber under plan version 1
  // the operator introduces version 2 at a different price (deliberately, in SQL, together with a new provider plan)
  await db.q(`update ccu_plan_versions set active = false where version = 1; insert into ccu_plan_versions (version, plan_id, price_paise, active, note) values (2, 'CCU_MONTHLY', 69000, true, 'test')`);
  await db.q(`update ccu_config set plan_price_paise = 69000 where id = 1`);
  const u2 = await db.user();
  assert.equal((await co(w, u2, 'one_time')).body.amount, 69000, 'new purchases use the new version');
  assert.equal((await db.q(`select amount_paise, plan_version from payment_transactions where user_id=$1`, [u2]))[0].plan_version, 2);
  const pay = fp.state.charge(A);                                                                                  // the existing subscriber's renewal is still 58000 at the provider
  assert.equal(pay.amount, 58000);
  assert.deepEqual((await w.webhook(hook.subscriptionCharged(fp.state.subs[A], pay))).outcomes, ['applied'], 'no renewal failure from the price change');
  const wrong = fp.state.charge(A, { amount: 69000 });                                                              // but a charge that does not match its own plan version is refused
  assert.deepEqual((await w.webhook(hook.subscriptionCharged(fp.state.subs[A], wrong))).outcomes, ['payment_rejected:amount_mismatch']);
  assert.equal((await db.q(`select count(*)::int n from payment_periods where payment_id=$1`, [wrong.id]))[0].n, 0);
  await db.close();
});

test('20. admin actions are narrow and audited: reconcile, inspect, recalculate, revoke-with-evidence; each records who, why, which payment, which account', async () => {
  const { db, fp, w, u } = await setup();
  const p = []; for (let i = 0; i < 3; i++) p.push((await payLate(db, fp, w, u)).pay);
  const admin = 'admin@ccu.example';
  // inspect
  const insp = await db.rpc('ccu_admin_inspect_payment', { p_payment_id: p[1].id, p_admin: admin });
  assert.equal(insp.found, true); assert.equal(insp.transaction.user_id, u); assert.equal(insp.period.status, 'valid');
  assert.equal((await db.q(`select actor, target, detail from access_audit_log where action='admin_payment_inspected'`))[0].actor, admin);
  // recalc: needs identity and reason
  await assert.rejects(() => db.rpc('ccu_admin_recalc', { p_user: u, p_admin: '', p_reason: 'long enough reason' }), /administrator identity/);
  await assert.rejects(() => db.rpc('ccu_admin_recalc', { p_user: u, p_admin: admin, p_reason: 'short' }), /reason/);
  assert.equal((await w.flow.adminRecalc(w.deps, { userId: u, admin, reason: 'x' })).status, 400);
  const before = await expiryOf(db, u);
  const rc = await w.flow.adminRecalc(w.deps, { userId: u, admin, reason: 'checking the ledger after a support call' });
  assert.equal(rc.status, 200); assert.equal(await expiryOf(db, u), before, 'recalculating a healthy account changes nothing');
  const rl = (await db.q(`select actor, target, detail from access_audit_log where action='admin_entitlement_recalculated'`))[0];
  assert.equal(rl.actor, admin); assert.equal(rl.target, u); assert.match(rl.detail.reason, /support call/); assert.ok('before_expiry' in rl.detail && 'after' in rl.detail);
  // revoke: no provider evidence, no revoke
  const noEv = await w.flow.adminRevokePayment(w.deps, { paymentId: p[0].id, admin, reason: 'customer asked us to remove this month' });
  assert.equal(noEv.status, 409); assert.equal(noEv.body.error, 'no_provider_evidence');
  assert.deepEqual((await periods(db, u)).map((x) => x.status), ['valid', 'valid', 'valid']);
  // reason required
  assert.equal((await w.flow.adminRevokePayment(w.deps, { paymentId: p[0].id, admin, reason: 'no' })).status, 400);
  // evidence: the provider shows the money returned (a refund whose webhook we never received)
  const realRefund = fp.state.refund(p[0].id);                                             // the provider's real refund object: it has its own refund id
  const rv = await w.flow.adminRevokePayment(w.deps, { paymentId: p[0].id, admin, reason: 'provider shows full refund; the webhook was missed' });
  assert.equal(rv.status, 200); assert.equal(rv.body.result, 'revoked');
  assert.deepEqual((await periods(db, u)).map((x) => x.status), ['reversed', 'valid', 'valid'], 'only that payment\'s month');
  near(assert, await expiryOf(db, u), addMonth(addMonth(Date.now())));
  const rev = (await db.q(`select actor, target, detail from access_audit_log where action='reversal_applied' and target=$1`, [p[0].id]))[0];
  assert.equal(rev.actor, admin); assert.equal(rev.detail.user_id, u); assert.match(rev.detail.reason, /webhook was missed/);
  assert.equal((await db.q(`select reversal_id from payment_reversals where payment_id=$1`, [p[0].id])).map((x) => x.reversal_id).join(), realRefund.id, 'recorded under the provider\'s REAL refund id, never a synthetic one');
  assert.equal((await w.flow.adminRevokePayment(w.deps, { paymentId: p[0].id, admin, reason: 'running it a second time must do nothing' })).body.result, 'already_reflected');
  // partial evidence: partial only
  fp.state.refund(p[1].id, { amount: 20000 });
  assert.equal((await w.flow.adminRevokePayment(w.deps, { paymentId: p[1].id, admin, reason: 'provider shows a partial refund' })).body.result, 'partially_reversed');
  assert.equal((await periods(db, u))[1].status, 'valid');
  // a payment we never recorded can never be granted by hand; neither can one with the wrong amount or a failed one
  fp.state.capture({ id: 'pay_nobody_0001', order_id: 'order_nobody' });
  assert.equal((await w.flow.adminReconcilePayment(w.deps, { paymentId: 'pay_nobody_0001', admin, reason: 'trying to grant an unknown payment' })).body.error, 'unknown_owner');
  const u3 = await db.user(); await db.q(`insert into payment_transactions (user_id, account_ref, gateway, order_id, amount_paise, payment_status, plan_id, purchase_reference, kind) values ($1,$1,'razorpay','order_cheap',$2,'created','CCU_MONTHLY','order_cheap','order')`, [u3, PRICE]);
  fp.state.capture({ id: 'pay_cheap_0001', order_id: 'order_cheap', amount: 100 });
  assert.equal((await w.flow.adminReconcilePayment(w.deps, { paymentId: 'pay_cheap_0001', admin, reason: 'amount does not match the order' })).body.error, 'amount_mismatch');
  assert.equal(await expiryOf(db, u3), null);
  await db.close();
});

test('20b. the payment functions cannot be called by a signed-in browser (anon / authenticated roles): the server key only', async () => {
  const { db, u } = await setup();
  for (const role of ['authenticated', 'anon']) {
    const c = await db.pool.connect();
    try {
      await c.query(`set role ${role}`);
      await assert.rejects(() => c.query(`select public.ccu_settle_payment($1, 'razorpay', 'pay_x', 'order_x', 58000, 'upi', 'order')`, [u]), /permission denied/, role + ' must not settle payments');
      await assert.rejects(() => c.query(`select public.ccu_admin_recalc($1, 'me@x.com', 'a long enough reason')`, [u]), /permission denied/);
      await assert.rejects(() => c.query(`insert into payment_periods (user_id, account_ref, gateway, payment_id, amount_paise, captured_at) values ($1,$1,'razorpay','pay_y',1,now())`, [u]), /permission denied/);
      await assert.rejects(() => c.query(`select * from payment_mandates`), /permission denied/);
      await assert.rejects(() => c.query(`select * from auto_renew_consent_status`), /permission denied/);
    } finally { await c.query('reset role'); c.release(); }
  }
  await db.close();
});
