// Reversal integrity: a refund is counted ONCE, by the provider's own refund id, however it reaches us (webhook, repeated webhook, administrator's catch-up), and the amounts counted
// against one payment can never exceed what was captured. There is no voluntary refund here: these tests are about reversals the provider itself makes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook, expiryOf, periods, payLate, buy, near, PRICE } from './support.mjs';
after(stopServer);
const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const refundHook = (fp, name, r) => hook.refund(name, r, fp.state.payments[r.payment_id]);
const revs = (db, paymentId) => db.q(`select reversal_id, status, amount_paise, counted_paise, over_capture from payment_reversals where payment_id=$1 order by created_at, reversal_id`, [paymentId]);
const ADMIN = 'admin@ccu.example';

test('11. THE reported defect: a 30,000 partial refund on a 58,000 payment is recorded by the administrator, then arrives again as the real webhook: it counts ONCE (30,000, not 60,000) and the month is NOT revoked', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay; const before = await expiryOf(db, u);
  const real = fp.state.refund(pay.id, { amount: 30000 });                                              // the provider returned 30,000 under its own refund id; our webhook was missed
  const rv = await w.flow.adminRevokePayment(w.deps, { paymentId: pay.id, admin: ADMIN, reason: 'provider shows a 30,000 refund; the webhook never arrived' });
  assert.equal(rv.status, 200); assert.equal(rv.body.result, 'partially_reversed'); assert.equal(rv.body.reversed_paise, 30000);
  assert.deepEqual((await revs(db, pay.id)).map((x) => [x.reversal_id, x.counted_paise]), [[real.id, 30000]], 'recorded under the provider\'s refund id');
  const out = await w.webhook(refundHook(fp, 'processed', real));                                       // now the genuine webhook for the SAME refund
  assert.deepEqual(out.outcomes, ['refund_unchanged'], 'nothing new');
  assert.equal((await revs(db, pay.id)).length, 1, 'still one reversal record');
  const row = (await periods(db, u))[0]; assert.equal(row.status, 'valid'); assert.equal(row.reversed_paise, 30000); assert.equal(await expiryOf(db, u), before, 'the month is not revoked');
  assert.equal((await db.q(`select refunded_paise, payment_status from payment_transactions where transaction_id=$1`, [pay.id]))[0].refunded_paise, 30000);
  // and the other order: the webhook first, the administrator second, is the same
  const pay2 = (await payLate(db, fp, w, u)).pay; const r2 = fp.state.refund(pay2.id, { amount: 30000 });
  await w.webhook(refundHook(fp, 'processed', r2));
  assert.equal((await w.flow.adminRevokePayment(w.deps, { paymentId: pay2.id, admin: ADMIN, reason: 'checking that the catch-up changes nothing' })).body.result, 'already_reflected');
  assert.equal((await revs(db, pay2.id))[0].counted_paise, 30000); assert.equal((await revs(db, pay2.id)).length, 1);
  // the administrator's action is auditable: who, why, which payment and refund
  const a = (await db.q(`select actor, target, detail from access_audit_log where action='admin_refunds_synced' and target=$1`, [pay.id]))[0];
  assert.equal(a.actor, ADMIN); assert.match(a.detail.reason, /webhook never arrived/); assert.deepEqual(a.detail.refunds, [real.id]);
  await db.close();
});

test('an administrator cannot invent a refund: no provider refund, nothing recorded; only real refund ids reach the ledger; a synthetic id is refused by the database', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay;
  assert.equal((await w.flow.adminRevokePayment(w.deps, { paymentId: pay.id, admin: ADMIN, reason: 'customer asked us to remove this month' })).body.error, 'no_provider_evidence');
  fp.state.payments[pay.id].amount_refunded = PRICE;                                                      // the payment says money went back, but there is no refund object to point at
  assert.equal((await w.flow.adminRevokePayment(w.deps, { paymentId: pay.id, admin: ADMIN, reason: 'payment shows refunded amount only' })).body.error, 'no_provider_evidence');
  assert.equal((await revs(db, pay.id)).length, 0);
  await assert.rejects(() => db.q(`insert into payment_reversals (gateway, reversal_id, kind, payment_id, amount_paise, status, counted_paise) values ('razorpay','admin:${pay.id}','refund',$1,100,'processed',100)`, [pay.id]), /payment_reversals_id_format/);
  await assert.rejects(() => db.rpc('ccu_record_reversal', { p_gateway: 'razorpay', p_reversal_id: 'admin:' + pay.id, p_kind: 'refund', p_payment_id: pay.id, p_amount: 100, p_status: 'processed' }), /payment_reversals_id_format/);
  assert.equal((await periods(db, u))[0].status, 'valid');
  await db.close();
});

test('12. two different partial refunds add up; the second does not replace the first; a duplicate of either changes nothing', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay; const before = await expiryOf(db, u);
  const r1 = fp.state.refund(pay.id, { amount: 20000 }), r2 = fp.state.refund(pay.id, { amount: 15000 });
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', r1))).outcomes, ['partially_refunded']);
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', r2))).outcomes, ['partially_refunded']);
  assert.equal((await periods(db, u))[0].reversed_paise, 35000);
  for (const r of [r1, r2, r1]) assert.deepEqual((await w.webhook(refundHook(fp, 'processed', r), 'evt_dup_' + r.id + Math.random())).outcomes, ['refund_unchanged']);   // new event ids, same refunds
  assert.equal((await periods(db, u))[0].reversed_paise, 35000, 'duplicates added nothing');
  assert.equal((await revs(db, pay.id)).length, 2);
  assert.equal(await expiryOf(db, u), before, 'partial refunds never shorten the month');
  assert.equal(w.sent.filter((m) => m.kind === 'partial_reversal').length, 2, 'two partial refunds, two (not five) emails, and they say access is not shortened');
  assert.equal(w.sent.filter((m) => m.kind === 'reversal').length, 0);
  await db.close();
});

test('duplicate refund events: the same webhook delivered twice, and the same refund under several event names, are one refund', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay;
  const r = fp.state.refund(pay.id);
  const first = await w.webhook(refundHook(fp, 'created', r), 'evt_A');
  assert.deepEqual((await w.webhook(refundHook(fp, 'created', r), 'evt_A')), { duplicate: true, outcomes: [] }, 'same delivery id: ignored');
  await w.webhook(refundHook(fp, 'processed', r), 'evt_B'); await w.webhook(refundHook(fp, 'speed_changed', r), 'evt_C');
  assert.deepEqual(first.outcomes, ['refunded']);
  assert.equal((await revs(db, pay.id)).length, 1); assert.equal((await periods(db, u))[0].reversed_paise, PRICE);
  assert.equal(w.sent.filter((m) => m.kind === 'reversal').length, 1, 'one email');
  await db.close();
});

test('13. pending then processed: a pending refund counts for nothing; when the provider processes it, it counts, once; a failed refund never counts', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay; const before = await expiryOf(db, u);
  const r = fp.state.refund(pay.id, { status: 'pending' });
  assert.deepEqual((await w.webhook(refundHook(fp, 'created', r))).outcomes, ['refund_pending']);
  assert.equal((await periods(db, u))[0].status, 'valid'); assert.equal((await revs(db, pay.id))[0].counted_paise, 0); assert.equal(await expiryOf(db, u), before);
  fp.state.refunds[r.id].status = 'processed'; fp.state.payments[pay.id].amount_refunded = PRICE;       // the provider completes it
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', r))).outcomes, ['refunded']);
  assert.equal((await periods(db, u))[0].status, 'reversed'); assert.equal((await revs(db, pay.id))[0].counted_paise, PRICE);
  assert.equal((await revs(db, pay.id)).length, 1, 'the same refund id, updated');
  const pay2 = (await payLate(db, fp, w, u)).pay; const f = fp.state.refund(pay2.id, { status: 'pending' });
  await w.webhook(refundHook(fp, 'created', f)); fp.state.refunds[f.id].status = 'failed'; await w.webhook(refundHook(fp, 'failed', f));
  assert.equal((await revs(db, pay2.id))[0].counted_paise, 0); assert.equal((await periods(db, u)).find((p) => p.payment_id === pay2.id).status, 'valid');
  await db.close();
});

test('14. a refund that arrives BEFORE its payment is settled waits, then is applied the moment the payment is recorded: the month is never granted', async () => {
  const { db, fp, w, u } = await setup();
  const co = await w.flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  const pay = fp.state.capture({ order_id: co.body.order_id, notes: { user_id: u } });
  const r = fp.state.refund(pay.id);                                                                      // refunded at the provider before we ever settled it
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', r))).outcomes, ['reversal_waiting_for_payment']);
  assert.equal((await revs(db, pay.id))[0].counted_paise, PRICE, 'held');
  assert.equal((await db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]))[0].n, 0, 'no period yet');
  const s = await w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: co.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' });
  assert.equal(s.ok, true);
  const p = (await periods(db, u))[0]; assert.equal(p.status, 'reversed'); assert.equal(p.reversed_paise, PRICE);
  const sub = (await db.q(`select subscription_status, expiry_date from user_subscriptions where user_id=$1 and platform='web'`, [u]))[0];
  assert.ok(!sub || new Date(sub.expiry_date) <= new Date(Date.now() + 5000), 'no access was granted for a refunded payment');
  assert.ok(!sub || ['refunded', 'expired'].includes(sub.subscription_status));
  assert.equal(w.sent.filter((m) => m.kind === 'success').length, 1);
  await db.close();
});

test('13b. a refund larger than the captured amount is capped at the captured amount, flagged, and alerted; the database itself refuses any counted total above the payment', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay;
  const big = fp.state.refund(pay.id, { amount: 70000 });                                                 // the provider (or a bug) reports more than was captured
  await w.webhook(refundHook(fp, 'processed', big));
  const [rv] = await revs(db, pay.id);
  assert.equal(rv.amount_paise, 70000, 'what the provider reported is kept as reported'); assert.equal(rv.counted_paise, PRICE, 'what is COUNTED never exceeds the payment'); assert.equal(rv.over_capture, true);
  assert.ok(w.alerts.some((a) => /exceed the captured amount/.test(a.subject)));
  assert.equal((await db.q(`select refunded_paise from payment_transactions where transaction_id=$1`, [pay.id]))[0].refunded_paise, PRICE);
  // the invariant is in the database, not only in the code: counting more than the payment fails at commit, whoever writes it
  const c = await db.pool.connect();
  try {
    await c.query('begin');
    await c.query(`update payment_reversals set counted_paise = $2 where payment_id = $1`, [pay.id, PRICE + 1]);
    await assert.rejects(() => c.query('commit'), /exceed the captured amount/);
  } finally { try { await c.query('rollback'); } catch {} c.release(); }
  const c2 = await db.pool.connect();
  try {
    await c2.query('begin');
    await c2.query(`insert into payment_reversals (gateway, reversal_id, kind, payment_id, user_id, amount_paise, status, counted_paise) values ('razorpay','rfnd_Second0000001','refund',$1,$2,100,'processed',100)`, [pay.id, u]);
    await assert.rejects(() => c2.query('commit'), /exceed the captured amount/);                         // 58,000 already counted + 100
  } finally { try { await c2.query('rollback'); } catch {} c2.release(); }
  assert.equal((await revs(db, pay.id)).length, 1);
  await db.close();
});

test('15. full reversal after several partial refunds: the last one completes it; anything beyond the captured amount is capped and flagged', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay;
  for (const amt of [10000, 20000]) await w.webhook(refundHook(fp, 'processed', fp.state.refund(pay.id, { amount: amt })));
  assert.equal((await periods(db, u))[0].status, 'valid'); assert.equal((await periods(db, u))[0].reversed_paise, 30000);
  const last = fp.state.refund(pay.id, { amount: 28000 });                                                // 10,000 + 20,000 + 28,000 = 58,000: the whole payment
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', last))).outcomes, ['refunded']);
  const p = (await periods(db, u))[0]; assert.equal(p.status, 'reversed'); assert.equal(p.reversed_paise, PRICE); assert.equal(p.reversal_status, 'full');
  assert.equal(w.sent.filter((m) => m.kind === 'reversal').length, 1, 'the "reversed" email is for the completion only');
  // a stray extra refund on an already fully refunded payment
  await w.webhook(refundHook(fp, 'processed', fp.state.refund(pay.id, { amount: 5000 })));
  const all = await revs(db, pay.id);
  assert.equal(all.reduce((a, x) => a + x.counted_paise, 0), PRICE, 'counted total is exactly the payment'); assert.equal(all.filter((x) => x.over_capture).length, 1);
  await db.close();
});

test('a chargeback (dispute lost) and a refund on the same payment together never count more than the payment', async () => {
  const { db, fp, w, u } = await setup();
  const pay = (await payLate(db, fp, w, u)).pay;
  await w.webhook(refundHook(fp, 'processed', fp.state.refund(pay.id, { amount: 40000 })));
  const d = fp.state.dispute(pay.id, { status: 'lost', phase: 'chargeback', amount: PRICE, amount_deducted: PRICE });
  await w.webhook(hook.dispute('lost', d, fp.state.payments[pay.id]), 'evt_lost');
  const all = await revs(db, pay.id);
  assert.equal(all.reduce((a, x) => a + x.counted_paise, 0), PRICE); assert.equal(all.length, 2); assert.equal((await periods(db, u))[0].status, 'reversed');
  assert.ok(all.every((x) => /^(rfnd|disp)_/.test(x.reversal_id)), 'refunds and disputes have their own provider ids');
  await db.close();
});

test('14b. an OLD payment\'s reversal with newer paid periods affects only its own month', async () => {
  const { db, fp, w, u } = await setup();
  const p = []; for (let i = 0; i < 3; i++) p.push((await payLate(db, fp, w, u)).pay);
  const before = await expiryOf(db, u);
  await w.flow.adminRevokePayment(w.deps, { paymentId: p[0].id, admin: ADMIN, reason: 'no real refund yet' }).then((r) => assert.equal(r.body.error, 'no_provider_evidence'));
  await w.webhook(refundHook(fp, 'processed', fp.state.refund(p[0].id)));
  assert.deepEqual((await periods(db, u)).map((x) => x.status), ['reversed', 'valid', 'valid']);
  assert.ok((await expiryOf(db, u)) < before && (await expiryOf(db, u)) > Date.now() + 40 * 864e5, 'one month fewer, two still ahead');
  await db.close();
});
