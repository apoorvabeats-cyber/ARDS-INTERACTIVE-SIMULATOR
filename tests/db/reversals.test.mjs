// Scenarios 4-9: reversals, refunds, partial refunds, disputes. A reversal affects ONLY its own payment's month; duplicates (by the PROVIDER's id) count once.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook, expiryOf, periods, payLate, near, PRICE, addMonth } from './support.mjs';
after(stopServer);
const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const months = (n) => { let t = Date.now(); for (let i = 0; i < n; i++) t = addMonth(t); return t; };
const refundHook = (fp, name, r) => hook.refund(name, r, fp.state.payments[r.payment_id]);

test('4. three paid months, then the OLDEST is refunded: only that month goes; the other two stay valid and there is no gap', async () => {
  const { db, fp, w, u } = await setup();
  const p = []; for (let i = 0; i < 3; i++) p.push((await payLate(db, fp, w, u)).pay);
  near(assert, await expiryOf(db, u), months(3));
  const r = fp.state.refund(p[0].id);
  const out = await w.webhook(refundHook(fp, 'processed', r));
  assert.deepEqual(out.outcomes, ['refunded']);
  const ps = await periods(db, u);
  assert.deepEqual(ps.map((x) => x.status), ['reversed', 'valid', 'valid']);
  assert.deepEqual(ps.map((x) => x.reversal_status), ['full', 'none', 'none']);
  near(assert, await expiryOf(db, u), months(2));
  assert.ok((await expiryOf(db, u)) > Date.now(), 'access is NOT revoked: newer paid months still cover today');
  assert.equal(new Date(ps[2].period_start).getTime(), new Date(ps[1].period_end).getTime(), 'the two remaining months are contiguous');
  assert.ok(new Date(ps[1].period_start).getTime() <= Date.now() + 1000, 'and start now, so there is no gap');
  assert.ok(w.sent.some((m) => m.kind === 'reversal'));
  const sub = (await db.q(`select subscription_status from user_subscriptions where user_id=$1`, [u]))[0];
  assert.equal(sub.subscription_status, 'active');
  await db.close();
});

test('5. an old reversal cannot revoke a newer paid period', async () => {
  const { db, fp, w, u } = await setup();
  const old = await payLate(db, fp, w, u, { days: 40 });                    // paid 40 days ago: its month has already been used
  const fresh = await payLate(db, fp, w, u);                                // paid now
  const before = await expiryOf(db, u);
  near(assert, before, months(1));
  await w.webhook(refundHook(fp, 'processed', fp.state.refund(old.pay.id)));
  const ps = await periods(db, u);
  assert.equal(ps.find((x) => x.payment_id === old.pay.id).status, 'reversed');
  assert.equal(ps.find((x) => x.payment_id === fresh.pay.id).status, 'valid');
  assert.equal(await expiryOf(db, u), before, 'the account is paid through exactly the same date as before');
  assert.equal((await db.q(`select subscription_status from user_subscriptions where user_id=$1`, [u]))[0].subscription_status, 'active');
  await db.close();
});

test('6. duplicate refund events (same refund id, any event id or event name) count once; the provider id is the key, not the webhook id', async () => {
  const { db, fp, w, u } = await setup();
  const a = (await payLate(db, fp, w, u)).pay, b = (await payLate(db, fp, w, u)).pay;
  const r = fp.state.refund(a.id);
  for (const [name, evt] of [['created', 'e1'], ['processed', 'e2'], ['processed', 'e3'], ['created', 'e1'], ['speed_changed', 'e4']]) await w.webhook(refundHook(fp, name, r), evt);
  await Promise.all(['e5', 'e6', 'e7'].map((e) => w.webhook(refundHook(fp, 'processed', r), e)));
  assert.equal((await db.q(`select count(*)::int n from payment_reversals where reversal_id=$1`, [r.id]))[0].n, 1);
  const row = (await periods(db, u)).find((x) => x.payment_id === a.id);
  assert.equal(row.reversed_paise, PRICE, 'reversed once (58000), not once per event');
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='reversal_applied' and target=$1`, [a.id]))[0].n, 1);
  near(assert, await expiryOf(db, u), months(1));
  // a SECOND, different refund id for the already fully refunded payment cannot reverse more than the payment's amount, nor touch the other payment
  const r2 = fp.state.refund(a.id, { amount: 1000 }); await w.webhook(refundHook(fp, 'processed', r2));
  assert.equal((await periods(db, u)).find((x) => x.payment_id === a.id).reversed_paise, PRICE);
  assert.equal((await periods(db, u)).find((x) => x.payment_id === b.id).status, 'valid');
  await db.close();
});

test('6b. a refund that is still pending or failed changes nothing; a refund that arrives BEFORE its payment is applied when the payment is recorded', async () => {
  const { db, fp, w, u } = await setup();
  const a = (await payLate(db, fp, w, u)).pay; const before = await expiryOf(db, u);
  const pend = fp.state.refund(a.id, { status: 'pending' }); await w.webhook(refundHook(fp, 'created', pend));
  assert.equal(await expiryOf(db, u), before, 'a refund the provider has not processed does not end the month');
  fp.state.refunds[pend.id].status = 'failed'; await w.webhook(refundHook(fp, 'failed', fp.state.refunds[pend.id]));
  assert.equal(await expiryOf(db, u), before);
  // reversal first, payment second
  const u2 = await db.user();
  const orderId = 'order_race_1'; await db.q(`insert into payment_transactions (user_id, account_ref, gateway, order_id, amount_paise, payment_status, plan_id, purchase_reference, kind) values ($1,$1,'razorpay',$2,$3,'created','CCU_MONTHLY',$2,'order')`, [u2, orderId, PRICE]);
  const pay = fp.state.capture({ order_id: orderId, notes: { user_id: u2 } });
  const rr = fp.state.refund(pay.id);
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', rr))).outcomes, ['reversal_waiting_for_payment']);
  const s = await w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: orderId, kind: 'order', actor: 'gateway:razorpay' });
  assert.equal(s.status, 'applied');
  assert.equal((await periods(db, u2))[0].status, 'reversed', 'the refund that came first is applied the moment the payment exists');
  assert.ok((await expiryOf(db, u2)) <= Date.now() + 1000);
  await db.close();
});

test('7. a PARTIAL refund is recorded and the administrator is alerted, but it does not revoke the whole subscription; the amounts add up', async () => {
  const { db, fp, w, u } = await setup();
  const a = (await payLate(db, fp, w, u)).pay; const before = await expiryOf(db, u);
  const r1 = fp.state.refund(a.id, { amount: 20000 });
  assert.deepEqual((await w.webhook(refundHook(fp, 'processed', r1))).outcomes, ['partially_refunded']);
  let row = (await periods(db, u))[0];
  assert.equal(row.status, 'valid'); assert.equal(row.reversal_status, 'partial'); assert.equal(row.reversed_paise, 20000);
  assert.equal(await expiryOf(db, u), before);
  assert.equal(w.alerts.filter((x) => /Partial refund/.test(x.subject)).length, 1);
  const r2 = fp.state.refund(a.id, { amount: 38000 });                                  // the rest, as a separate refund: now the payment is fully returned
  await w.webhook(refundHook(fp, 'processed', r2));
  row = (await periods(db, u))[0];
  assert.equal(row.status, 'reversed'); assert.equal(row.reversed_paise, PRICE);
  await db.close();
});

test('8. dispute creation is persisted, linked to the right payment and account, kept in history, alerted to the administrators, and does NOT revoke access', async () => {
  const { db, fp, w, u } = await setup();
  const a = (await payLate(db, fp, w, u)).pay; const before = await expiryOf(db, u);
  const d = fp.state.dispute(a.id);
  const ev = hook.dispute('created', d, fp.state.payments[a.id]);
  assert.deepEqual((await w.webhook(ev, 'dsp_evt_1')).outcomes, ['dispute_open']);
  const row = (await db.q(`select * from payment_disputes where dispute_id=$1`, [d.id]))[0];
  assert.equal(row.payment_id, a.id); assert.equal(row.user_id, u); assert.equal(row.linked, true);
  assert.equal(row.status, 'open'); assert.equal(row.phase, 'chargeback'); assert.equal(row.amount_paise, PRICE); assert.ok(row.respond_by);
  assert.equal((await db.q(`select count(*)::int n from payment_dispute_events where dispute_id=$1`, [d.id]))[0].n, 1);
  assert.equal(w.alerts.length, 1); assert.match(w.alerts[0].subject, /created/);
  assert.equal(await expiryOf(db, u), before, 'opening a dispute does not take access away');
  assert.equal((await periods(db, u))[0].status, 'valid');
  assert.equal((await w.webhook(ev, 'dsp_evt_1')).duplicate, true, 'the same delivery again: nothing more');
  await w.webhook(hook.dispute('under_review', fp.state.dispute(a.id, { id: d.id, status: 'under_review' }), fp.state.payments[a.id]), 'dsp_evt_2');
  assert.equal((await db.q(`select count(*)::int n from payment_dispute_events where dispute_id=$1`, [d.id]))[0].n, 2, 'history grows by one row per distinct event');
  assert.equal((await db.q(`select count(*)::int n from payment_disputes where dispute_id=$1`, [d.id]))[0].n, 1);
  assert.deepEqual((await db.rpc('ccu_unapplied')).disputes_open.map((x) => x.dispute_id), [d.id], 'an open dispute is on the administrators\' list');
  // a dispute on a payment we have no record of is still persisted (unlinked) and alerted
  fp.state.capture({ id: 'pay_unknown_0001', order_id: 'order_x' });
  const du = fp.state.dispute('pay_unknown_0001');
  assert.deepEqual((await w.webhook(hook.dispute('created', du, fp.state.payments['pay_unknown_0001']), 'dsp_evt_3')).outcomes, ['dispute_open']);
  const un = (await db.q(`select linked, user_id from payment_disputes where dispute_id=$1`, [du.id]))[0];
  assert.equal(un.linked, false); assert.equal(un.user_id, null);
  assert.ok(w.alerts.some((x) => /NOT found in our records/.test(x.text)));
  await db.close();
});

test('9. dispute WON keeps access; dispute LOST reverses only the linked payment; a lost dispute is final even if a conflicting event follows', async () => {
  const { db, fp, w, u } = await setup();
  const p = []; for (let i = 0; i < 3; i++) p.push((await payLate(db, fp, w, u)).pay);
  const e3 = await expiryOf(db, u);
  // won
  const dw = fp.state.dispute(p[0].id); await w.webhook(hook.dispute('created', dw, fp.state.payments[p[0].id]), 'w1');
  fp.state.dispute(p[0].id, { id: dw.id, status: 'won' });
  assert.deepEqual((await w.webhook(hook.dispute('won', fp.state.disputes[dw.id], fp.state.payments[p[0].id]), 'w2')).outcomes, ['dispute_won']);
  assert.equal(await expiryOf(db, u), e3, 'won: nothing is reversed');
  assert.equal((await db.q(`select count(*)::int n from payment_reversals`))[0].n, 0);
  // lost, on the MIDDLE payment
  const dl = fp.state.dispute(p[1].id); await w.webhook(hook.dispute('created', dl, fp.state.payments[p[1].id]), 'l1');
  assert.equal(await expiryOf(db, u), e3);
  fp.state.dispute(p[1].id, { id: dl.id, status: 'lost' });
  const lost = await w.webhook(hook.dispute('lost', fp.state.disputes[dl.id], fp.state.payments[p[1].id]), 'l2');
  assert.deepEqual(lost.outcomes, ['dispute_lost_reversed']);
  assert.deepEqual((await periods(db, u)).map((x) => x.status), ['valid', 'reversed', 'valid']);
  near(assert, await expiryOf(db, u), months(2));
  assert.equal((await db.q(`select kind, status, counted_paise from payment_reversals where reversal_id=$1`, [dl.id]))[0].counted_paise, PRICE);
  assert.ok(w.alerts.some((x) => /lost/.test(x.subject)));
  // the same lost event twice, and a contradictory later event
  await w.webhook(hook.dispute('lost', fp.state.disputes[dl.id], fp.state.payments[p[1].id]), 'l2');
  assert.equal((await db.q(`select count(*)::int n from payment_reversals where reversal_id=$1`, [dl.id]))[0].n, 1);
  fp.state.dispute(p[1].id, { id: dl.id, status: 'won' });
  await w.webhook(hook.dispute('won', fp.state.disputes[dl.id], fp.state.payments[p[1].id]), 'l3');
  assert.equal((await db.q(`select status, conflict from payment_disputes where dispute_id=$1`, [dl.id]))[0].conflict, true, 'flagged for a human');
  assert.equal((await periods(db, u))[1].status, 'reversed', 'the lost dispute stays applied until an administrator decides otherwise');
  await db.close();
});
