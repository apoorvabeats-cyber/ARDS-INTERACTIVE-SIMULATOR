// Tests: duplicate and out-of-order Razorpay webhook deliveries, against the real migrated PostgreSQL and the fake provider.
// Local only. Nothing here contacts Razorpay or Supabase. Each test states the contract, then tries to break it.
//
// What is NOT repeated here (already covered in the repo): the same event id twice, a second event id for the same payment, verify-payment racing the webhook (payment-atomicity 3),
// 6 identical deliveries at once through the real bundle (bundle-exec F9), refunds that arrive before their payment (reversals 6b/14), cancel followed by late activation/charge (checkout-mandates 16).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook, expiryOf, periods, PRICE, addMonth } from './support.mjs';
import { CONSENT_VERSION, TERMS_VERSION } from '../../supabase/functions/_shared/policy.mjs';
after(stopServer);

const AR = { auto_renew_consent: true, consent_version: CONSENT_VERSION, terms_version: TERMS_VERSION };
const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const co = (w, u, mode, body = {}) => w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode, body });
const clone = (x) => structuredClone(x);
const tx = (db, u) => db.q(`select order_id, transaction_id, payment_status, failure_reason from payment_transactions where user_id=$1 order by created_at, id`, [u]);
const count = (db, t) => db.q(`select count(*)::int n from ${t}`).then((r) => r[0].n);
const mandate = (db, u) => db.q(`select status, last_event_at from payment_mandates where user_id=$1`, [u]).then((r) => r[0]);

test('WH-1. payment.failed arriving AFTER the same order was paid is ignored: the payment stays captured, access is unchanged, nobody is told it failed', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time'); const pay = fp.state.capture({ order_id: c.body.order_id, notes: { user_id: u } });
  assert.deepEqual((await w.webhook(hook.paymentCaptured(pay), 'cap1')).outcomes, ['applied']);
  const exp = await expiryOf(db, u); const sentBefore = w.sent.length;
  // the same payment reported failed late (a reordered or forged-then-signed event), and an earlier attempt of the same order reported failed late
  const late1 = await w.webhook(hook.paymentFailed(pay), 'fail-late-1');
  const late2 = await w.webhook(hook.paymentFailed({ ...pay, id: 'pay_attempt_1' }), 'fail-late-2');
  assert.deepEqual([late1.outcomes, late2.outcomes], [['failed_ignored'], ['failed_ignored']]);
  assert.deepEqual((await tx(db, u)).map((t) => t.payment_status), ['captured']);
  assert.equal(await expiryOf(db, u), exp, 'access unchanged');
  assert.equal(w.sent.filter((s) => s.kind === 'failed').length, 0, 'no failure message was sent for a paid order'); assert.equal(w.sent.length, sentBefore);
  assert.equal((await periods(db, u)).length, 1);
  await db.close();
});

test('WH-2. a failed attempt and then a successful retry on the SAME order: access is granted once; a late redelivery of the old failure cannot undo it', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time'); const O = c.body.order_id;
  const failed = { id: 'pay_try_1', order_id: O, amount: PRICE, currency: 'INR', method: 'upi', notes: { user_id: u } };
  const f1 = await w.webhook(hook.paymentFailed(failed), 'f1'); assert.deepEqual(f1.outcomes, ['failed_recorded']);
  assert.deepEqual((await tx(db, u)).map((t) => t.payment_status), ['failed']);
  assert.equal(await expiryOf(db, u), null, 'a failed attempt grants nothing');
  // the person retries in the same Razorpay window: a second payment on the same order is captured
  const ok = fp.state.capture({ order_id: O, notes: { user_id: u } });
  const r = await w.webhook(hook.paymentCaptured(ok), 'cap-retry'); assert.deepEqual(r.outcomes, ['applied'], 'the retry on a previously failed order is accepted: ' + JSON.stringify(r));
  const exp = await expiryOf(db, u); assert.ok(exp > Date.now() + 25 * 864e5, 'one month granted');
  assert.equal((await periods(db, u)).length, 1);
  // the old failure arrives again, as a NEW delivery
  const again = await w.webhook(hook.paymentFailed(failed), 'f1-redelivered-as-new'); assert.deepEqual(again.outcomes, ['failed_ignored']);
  assert.equal(await expiryOf(db, u), exp); assert.equal((await periods(db, u)).length, 1);
  assert.ok((await tx(db, u)).some((t) => t.payment_status === 'captured' && t.transaction_id === ok.id), 'the successful payment is the recorded one');
  await db.close();
});

test('WH-3. events about things we do not know change nothing: a failure for an unknown order, a capture whose order and payment belong to nobody', async () => {
  const { db, fp, w, u } = await setup();
  const rows = async () => [await count(db, 'payment_transactions'), await count(db, 'payment_periods'), await count(db, 'user_subscriptions')];
  const before = await rows();
  assert.deepEqual((await w.webhook(hook.paymentFailed({ id: 'pay_x', order_id: 'order_nobody', amount: PRICE }), 'unk-f')).outcomes, ['failed_ignored']);
  const stray = fp.state.capture({ order_id: 'order_nobody', notes: { user_id: u } });          // the notes name an account, but we never created that order: notes are not trusted
  assert.deepEqual((await w.webhook(hook.paymentCaptured(stray), 'unk-c')).outcomes, ['payment_captured:unknown_owner']);
  assert.deepEqual(await rows(), before, 'no ledger row, no period, no subscription');
  assert.equal(await expiryOf(db, u), null);
  // and the same stray payment can still be settled legitimately later, once the order is ours (nothing was burned)
  const c = await co(w, u, 'one_time');
  const mine = fp.state.capture({ order_id: c.body.order_id, notes: { user_id: u } });
  assert.deepEqual((await w.webhook(hook.paymentCaptured(mine), 'real-c')).outcomes, ['applied']);
  await db.close();
});

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString().slice(0, 16));
/** Two real, past renewal cycles (about 2 months ago to 1 month ago, then 1 month ago to now), delivered in the given order. Returns what the account ends up with. */
async function twoCycles(order) {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'active';
  const n = new Date(); const t0 = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 2, n.getUTCDate(), 10), t1 = addMonth(t0), t2 = addMonth(t1);
  const ev = {};
  for (const [k, st, en] of [[1, t0, t1], [2, t1, t2]]) { const p = fp.state.charge(A, { start: st, end: en }); ev[k] = hook.subscriptionCharged(clone(fp.state.subs[A]), clone(p)); }
  for (const k of order) await w.webhook(ev[k], 'cyc' + k);
  const exp = await expiryOf(db, u), per = (await periods(db, u)).map((p) => p.payment_id).sort();
  for (const k of [1, 2]) assert.deepEqual((await w.webhook(ev[k], 'replay' + k + Math.random())).outcomes, ['duplicate'], 'replay of cycle ' + k);   // the whole backlog again, as new deliveries
  assert.equal(await expiryOf(db, u), exp, 'replays change nothing'); assert.deepEqual((await periods(db, u)).map((p) => p.payment_id).sort(), per);
  const r = { exp, fair: Math.floor(t2 / 1000) * 1000, n: per.length }; await db.close(); return r;
}

test('WH-4. two renewals delivered in order: paid through the end of the second cycle, one period each, and replaying both as new deliveries changes nothing', async () => {
  const r = await twoCycles([1, 2]);
  assert.equal(r.n, 2); assert.equal(r.exp, r.fair, `paid through ${iso(r.fair)}, got ${iso(r.exp)}`);
});

// FINDING F-G (fixed on staging as staging_10): the ledger replays payments in the order WE recorded them (captured_at = now() when settled), not the order the provider captured them. If an older renewal is
// settled after a newer one (a webhook outage longer than Razorpay's retry window followed by manual reconciliation, or a very late delivery) the older month is chained AFTER the newer one,
// so the account is paid through one month MORE than was paid for. In order it is exact. Fixed by F-G (staging_10), so it now runs as an ordinary test.
test('WH-4b. two renewals settled in REVERSE order end at the same date as in order (the ledger must not over-grant)', async () => {
  const inOrder = await twoCycles([1, 2]); const reversed = await twoCycles([2, 1]);
  assert.equal(reversed.n, 2);
  assert.equal(reversed.exp, inOrder.exp, `in order: ${iso(inOrder.exp)}; reversed: ${iso(reversed.exp)} (paid for two cycles ending ${iso(inOrder.fair)})`);
});

test('WH-9. the two events of ONE renewal arrive in either order (payment.captured without a billing period, subscription.charged with it): one period, one month, same final date, the period attached whichever comes first', async () => {
  const finals = [];
  for (const order of [['captured', 'charged'], ['charged', 'captured']]) {
    const { db, fp, w, u } = await setup();
    const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'authenticated'; await w.webhook(hook.subscription('authenticated', clone(fp.state.subs[A])), 'a');
    const pay = fp.state.charge(A); const evs = { captured: hook.paymentCaptured(clone(pay)), charged: hook.subscriptionCharged(clone(fp.state.subs[A]), clone(pay)) };
    const outs = []; for (const k of order) outs.push((await w.webhook(evs[k], 'x-' + k)).outcomes.join());
    assert.equal(outs[0], 'applied', order.join('>') + ': ' + outs.join(' | '));
    assert.ok(['duplicate'].includes(outs[1]), order.join('>') + ': ' + outs.join(' | '));
    const per = await db.q(`select provider_start, provider_end from payment_periods where user_id=$1`, [u]);
    assert.equal(per.length, 1, 'one period'); assert.ok(per[0].provider_start && per[0].provider_end, 'the billing period is attached whichever event came first (' + order.join('>') + ')');
    finals.push(await expiryOf(db, u)); await db.close();
  }
  assert.ok(Math.abs(finals[0] - finals[1]) < 60000, `same final date either way: ${iso(finals[0])} vs ${iso(finals[1])}`);
});

test('WH-5. mandate events carry the provider\'s event time: an older "authenticated" or "pending" arriving after "activated" is stale and does not move the mandate back; a newer one does', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; const sub = () => clone(fp.state.subs[A]);
  const at = (ev, secondsAgo) => ({ ...ev, created_at: Math.floor(Date.now() / 1000) - secondsAgo });
  fp.state.subs[A].status = 'authenticated'; await w.webhook(at(hook.subscription('authenticated', sub()), 300), 'm-auth');
  fp.state.subs[A].status = 'active'; assert.deepEqual((await w.webhook(at(hook.subscription('activated', sub()), 100), 'm-act')).outcomes, ['mandate_active']);
  const old = await w.webhook(at(hook.subscription('authenticated', sub()), 200), 'm-old-auth'); assert.deepEqual(old.outcomes, ['mandate_stale']);
  const oldPending = await w.webhook(at(hook.subscription('pending', { ...sub(), status: 'pending' }), 150), 'm-old-pend'); assert.ok(oldPending.outcomes.includes('mandate_stale'), JSON.stringify(oldPending.outcomes));
  assert.equal((await mandate(db, u)).status, 'active', 'still active');
  const newer = await w.webhook(at(hook.subscription('halted', { ...sub(), status: 'halted' }), 10), 'm-new-halt'); assert.deepEqual(newer.outcomes, ['mandate_halted']);
  assert.equal((await mandate(db, u)).status, 'halted');
  // a genuine cancellation is never stale, however old its timestamp
  fp.state.subs[A].status = 'cancelled'; assert.deepEqual((await w.webhook(at(hook.subscription('cancelled', sub()), 4000), 'm-cancel')).outcomes, ['mandate_cancelled']);
  await db.close();
});

test('WH-6. one payment delivered under 8 different event ids and by verify-payment at the same moment: one period, one month, every other call a duplicate', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time'); const pay = fp.state.capture({ order_id: c.body.order_id, notes: { user_id: u } }); const ev = hook.paymentCaptured(pay);
  const rs = await Promise.allSettled([
    ...Array.from({ length: 8 }, (_, i) => w.webhook(ev, 'par' + i)),
    w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: c.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' }),
  ]);
  assert.ok(rs.every((r) => r.status === 'fulfilled'), JSON.stringify(rs.filter((r) => r.status === 'rejected').map((r) => String(r.reason))));
  const names = rs.map((r) => r.value.outcomes ? r.value.outcomes.join() : r.value.status);
  assert.equal(names.filter((n) => n === 'applied').length, 1, 'exactly one call did the work: ' + names.join(' '));
  assert.ok(names.every((n) => n === 'applied' || n === 'duplicate'), names.join(' '));
  assert.equal((await periods(db, u)).length, 1); assert.equal((await tx(db, u)).length, 1);
  const exp = await expiryOf(db, u); assert.ok(exp > Date.now() + 25 * 864e5 && exp < Date.now() + 33 * 864e5, 'one month');
  await db.close();
});

test('WH-7. a delivery that fails part-way (provider unreadable) is recorded as failed, grants nothing, and the redelivery of the SAME event is processed once; the next one is a duplicate', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time'); const pay = fp.state.capture({ order_id: c.body.order_id, notes: { user_id: u } }); const ev = hook.paymentCaptured(pay);
  fp.state.readFailures = 1;
  await assert.rejects(w.webhook(ev, 'retry-me'));
  assert.equal(await expiryOf(db, u), null, 'nothing granted by the failed attempt');
  const row = (await db.q(`select processed_at, outcome from payment_events where event_key = 'razorpay:retry-me'`))[0]; assert.equal(row.processed_at, null); assert.match(row.outcome, /^failed:/);
  assert.deepEqual((await w.webhook(ev, 'retry-me')).outcomes, ['applied']);
  const done = (await db.q(`select processed_at, outcome from payment_events where event_key = 'razorpay:retry-me'`))[0]; assert.ok(done.processed_at); assert.equal(done.outcome, 'applied');
  assert.equal((await w.webhook(ev, 'retry-me')).duplicate, true);
  assert.equal((await periods(db, u)).length, 1);
  await db.close();
});

test('WH-8. the first delivery of an event id wins: a different body under an id already finished is a duplicate and applies nothing (documented behaviour)', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time'); const o = c.body.order_id;
  const first = await w.webhook(hook.paymentFailed({ id: 'pay_a', order_id: o, amount: PRICE }), 'same-id');
  assert.deepEqual(first.outcomes, ['failed_recorded']);
  const pay = fp.state.capture({ order_id: o, notes: { user_id: u } });
  const second = await w.webhook(hook.paymentCaptured(pay), 'same-id'); assert.equal(second.duplicate, true);
  assert.equal(await expiryOf(db, u), null, 'nothing was granted by the second body');
  // the payment is not lost: its own event id (or verify-payment, or an administrator reconcile) settles it
  assert.deepEqual((await w.webhook(hook.paymentCaptured(pay), 'own-id')).outcomes, ['applied']);
  await db.close();
});
