// Scenarios 13-17: duplicate-order guards, one mandate per account, cancellation (incl. failure and late events), consent persistence.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook, expiryOf, periods, payLate, near, buy, PRICE, addMonth } from './support.mjs';
import { CONSENT_VERSION, TERMS_VERSION, CONSENT_TEXT, sha256Hex } from '../../supabase/functions/_shared/policy.mjs';
after(stopServer);
const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const AR = { auto_renew_consent: true, consent_version: CONSENT_VERSION, terms_version: TERMS_VERSION };
const co = (w, u, mode, body = {}) => w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode, body });
const orders = (fp) => fp.state.calls.filter((c) => c[0] === 'POST' && c[1] === '/orders').length;
const subsMade = (fp) => fp.state.calls.filter((c) => c[0] === 'POST' && c[1] === '/subscriptions').length;
const mandates = (db, u) => db.q(`select provider_ref, status, last_error, cancel_requested_at, cancelled_at, provider_confirmed_at, provider_status from payment_mandates where user_id=$1 order by created_at`, [u]);
/** The person completes the mandate at the bank, the provider charges the first cycle, and our webhook arrives. */
async function activate(fp, w, subId) {
  const sub = fp.state.subs[subId]; sub.status = 'authenticated';
  await w.webhook(hook.subscription('authenticated', sub));
  const pay = fp.state.charge(subId);
  const out = await w.webhook(hook.subscriptionCharged(fp.state.subs[subId], pay));
  await w.webhook(hook.subscription('activated', fp.state.subs[subId]));
  return { pay, out };
}

test('13. duplicate open-order requests: one open order per account, reused while unpaid; manual renewal is NOT blocked; the guard counts from the CAPTURE time', async () => {
  const { db, fp, w, u } = await setup();
  const rs = await Promise.all(Array.from({ length: 8 }, () => co(w, u, 'one_time')));
  assert.equal(orders(fp), 1, 'eight simultaneous requests, one provider order');
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where user_id=$1 and payment_status='created'`, [u]))[0].n, 1);
  const open = (await db.q(`select order_id from payment_transactions where user_id=$1`, [u]))[0].order_id;
  assert.ok(rs.every((r) => (r.status === 200 && r.body.order_id === open) || (r.status === 409 && r.body.error === 'checkout_in_progress')));
  assert.equal((await co(w, u, 'one_time')).body.order_id, open, 'later requests reuse the same unpaid order'); assert.equal(orders(fp), 1);
  // the page can never choose the price
  assert.equal((await co(w, u, 'one_time', { amount: 100, price: 1 })).body.amount, PRICE);
  // an unpaid order older than 15 minutes is abandoned and replaced
  await db.q(`update payment_transactions set created_at = now() - interval '20 minutes' where order_id=$1`, [open]);
  const fresh = await co(w, u, 'one_time'); assert.equal(fresh.status, 200); assert.notEqual(fresh.body.order_id, open); assert.equal(orders(fp), 2);
  assert.equal((await db.q(`select payment_status, failure_reason from payment_transactions where order_id=$1`, [open]))[0].failure_reason, 'abandoned');
  // pay it: a second purchase straight away is refused (recent_payment) ...
  const pay = fp.state.capture({ order_id: fresh.body.order_id, notes: { user_id: u } });
  await w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: fresh.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' });
  const again = await co(w, u, 'one_time'); assert.equal(again.status, 409); assert.equal(again.body.error, 'recent_payment');
  // ... but a manual renewal a few minutes later is allowed (and adds a month after the current one)
  await db.q(`update payment_transactions set captured_at = now() - interval '5 minutes' where transaction_id=$1`, [pay.id]);
  const renew = await co(w, u, 'one_time'); assert.equal(renew.status, 200);
  await db.close();
});

test('13b. the recent-payment guard uses the CAPTURE time, not the order creation time', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time');
  await db.q(`update payment_transactions set created_at = now() - interval '14 minutes' where order_id=$1`, [c.body.order_id]);     // the order is old ...
  const pay = fp.state.capture({ order_id: c.body.order_id, notes: { user_id: u } });
  await w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: c.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' });   // ... but was paid just now
  assert.equal((await co(w, u, 'one_time')).body.error, 'recent_payment');
  await db.close();
});

test('13c. a provider failure while creating the order releases the slot: nothing is stranded, the next try works', async () => {
  const { db, fp, w, u } = await setup();
  fp.state.createFailures = 1;
  const bad = await co(w, u, 'one_time'); assert.equal(bad.status, 502); assert.equal(bad.body.error, 'gateway_error');
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where user_id=$1 and payment_status='created'`, [u]))[0].n, 0, 'no open slot left behind');
  const ok = await co(w, u, 'one_time'); assert.equal(ok.status, 200);
  await db.close();
});

test('14. two active-mandate creation attempts produce ONE mandate and ONE provider subscription; a second live mandate is cancelled so the person is billed once', async () => {
  const { db, fp, w, u } = await setup();
  const rs = await Promise.all(Array.from({ length: 6 }, () => co(w, u, 'auto_renew', AR)));
  assert.equal(subsMade(fp), 1, 'six simultaneous requests, one provider subscription');
  const ms = await mandates(db, u); assert.equal(ms.length, 1); assert.equal(ms[0].status, 'created');
  assert.equal((await db.q(`select count(*)::int n from auto_renew_consents where user_id=$1`, [u]))[0].n, 1, 'one consent record');
  assert.ok(rs.filter((r) => r.status === 200).every((r) => r.body.subscription_id === ms[0].provider_ref));
  assert.equal((await co(w, u, 'auto_renew', AR)).body.subscription_id, ms[0].provider_ref, 'the same checkout is reused');
  const A = ms[0].provider_ref;
  // A is abandoned (the person came back after 20 minutes); a NEW checkout B replaces it and A is cancelled at the provider
  await db.q(`update payment_mandates set created_at = now() - interval '20 minutes' where provider_ref=$1`, [A]);
  const B = (await co(w, u, 'auto_renew', AR)).body.subscription_id; assert.notEqual(B, A);
  assert.equal(fp.state.subs[A].status, 'cancelled', 'the abandoned mandate was ended at the provider');
  assert.deepEqual((await mandates(db, u)).map((m) => m.status), ['abandoned', 'created']);
  assert.ok((await mandates(db, u))[0].provider_confirmed_at, 'and the confirmation is recorded');
  // the person finishes B: active. Now no second mandate can be started
  await activate(fp, w, B);
  await db.q(`update payment_transactions set captured_at = now() - interval '5 minutes' where user_id=$1`, [u]);
  assert.equal((await co(w, u, 'auto_renew', AR)).body.error, 'auto_renew_already_active');
  assert.equal((await co(w, u, 'one_time')).body.error, 'auto_renew_already_active', 'a manual month on top of auto-renewal would double-bill, so it is refused');
  assert.equal((await db.q(`select count(*)::int n from payment_mandates where user_id=$1 and status in ('created','authenticated','active','pending')`, [u]))[0].n, 1);
  // the database itself refuses a second open mandate, whatever the application does
  await assert.rejects(() => db.q(`insert into payment_mandates (user_id, account_ref, provider_ref, status) values ($1,$1,'sub_rogue','created')`, [u]), /payment_mandates_one_open_uq|duplicate key/);
  await db.close();
});

test('14b. an authorisation that finishes AFTER we gave up on it: it carries on if nothing else is live, and an unpaid newer checkout is cancelled', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id;
  fp.state.cancelFailures = 1;                                                                    // ending A at the provider fails this time: A stays live there
  await db.q(`update payment_mandates set created_at = now() - interval '20 minutes' where provider_ref=$1`, [A]);
  const B = (await co(w, u, 'auto_renew', AR)).body.subscription_id;
  assert.equal(fp.state.subs[A].status, 'created', 'ending A failed: it is still live at the provider');
  fp.state.subs[A].status = 'authenticated';
  const pay = fp.state.charge(A);                                                                 // the person did finish A, and the provider charged it
  const out = await w.webhook(hook.subscriptionCharged(fp.state.subs[A], pay));
  assert.deepEqual(out.outcomes, ['applied'], 'the money is real: the month is granted');
  const ms = Object.fromEntries((await mandates(db, u)).map((m) => [m.provider_ref, m.status]));
  assert.equal(ms[A], 'active'); assert.equal(ms[B], 'superseded', 'the unpaid newer checkout gives way to the one that was paid');
  assert.equal(fp.state.subs[B].status, 'cancelled', 'and it is cancelled at the provider');
  await db.close();
});

test('14c. a mandate charged while ANOTHER mandate is already active is ended at the provider (cycle end), the payment is still applied once', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
  // a stray second subscription for the same account exists at the provider (created by an older version, or a race): insert it as an adopted mandate that was charged
  fp.state.subs['sub_stray'] = { id: 'sub_stray', plan_id: 'plan_TEST', status: 'authenticated', notes: { user_id: u }, paid_count: 0, current_start: null, current_end: null };
  await db.q(`insert into payment_mandates (user_id, account_ref, provider_ref, status) values ($1,$1,'sub_stray','abandoned')`, [u]);
  const pay = fp.state.charge('sub_stray');
  const out = await w.webhook(hook.subscriptionCharged(fp.state.subs['sub_stray'], pay));
  assert.deepEqual(out.outcomes, ['applied']);
  const ms = Object.fromEntries((await mandates(db, u)).map((m) => [m.provider_ref, m.status]));
  assert.equal(ms[A], 'active', 'the established mandate is kept'); assert.equal(ms['sub_stray'], 'superseded');
  assert.equal(fp.state.subs['sub_stray'].cancel_at_cycle_end, 1, 'the extra one is cancelled at the provider so it never charges again');
  assert.equal((await periods(db, u)).length, 2);
  await db.close();
});

test('15. a mandate cancellation that FAILS at the provider leaves the mandate active (never "cancelled" locally) and can be retried safely', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
  const exp = await expiryOf(db, u);
  fp.state.cancelFailures = 1;
  const bad = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'user@example.com' });
  assert.equal(bad.status, 502); assert.equal(bad.body.error, 'gateway_error');
  let m = (await mandates(db, u))[0];
  assert.equal(m.status, 'active', 'not marked cancelled: the provider did not confirm'); assert.ok(m.last_error);
  assert.equal(m.cancelled_at, null); assert.equal(m.provider_confirmed_at, null);
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, true, 'the person is told the truth: still on');
  assert.equal((await db.q(`select count(*)::int n from payment_mandate_events e join payment_mandates m on m.id=e.mandate_id where m.user_id=$1 and e.event='cancel_failed'`, [u]))[0].n, 1);
  // retry
  const good = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'user@example.com' });
  assert.equal(good.status, 200); assert.equal(good.body.ok, true);
  m = (await mandates(db, u))[0];
  assert.equal(m.status, 'cancel_requested', 'the provider will stop charging at the cycle end'); assert.ok(m.provider_confirmed_at); assert.equal(m.last_error, null);
  assert.equal((await db.q(`select auto_renew_status, mandate_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, false);
  assert.equal(await expiryOf(db, u), exp, 'paid access is untouched by cancelling');
  // the provider's own confirmation at the end of the cycle
  fp.state.subs[A].status = 'cancelled'; await w.webhook(hook.subscription('cancelled', fp.state.subs[A]));
  m = (await mandates(db, u))[0]; assert.equal(m.status, 'cancelled'); assert.ok(m.cancelled_at);
  assert.equal((await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'x' })).body.error, 'no_auto_renew');
  await db.close();
});

test('15b. cancelling a mandate that has no billing cycle yet falls back to an immediate cancel; a cancel that "fails" because it was already cancelled is recognised', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id;
  fp.state.subs[A].status = 'authenticated'; await w.webhook(hook.subscription('authenticated', fp.state.subs[A]));
  const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });
  assert.equal(r.status, 200); assert.equal(fp.state.subs[A].status, 'cancelled');
  assert.equal((await mandates(db, u))[0].status, 'cancelled');
  // already cancelled at the provider, while we still think it is live
  const u2 = await db.user(); const B = (await co(w, u2, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, B);
  fp.state.subs[B].status = 'cancelled'; fp.state.cancelFailures = 5;
  const r2 = await w.flow.cancelAutoRenew(w.deps, { userId: u2, actor: 'u2' });
  assert.equal(r2.status, 200); assert.equal((await mandates(db, u2))[0].status, 'cancelled', 'the provider says it is cancelled, so it is');
  await db.close();
});

test('16. cancellation followed by a LATE renewal or activation event: the mandate is never reopened; a charge that really happened still pays its own month, once', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
  fp.state.subs[A].status = 'cancelled';
  const cancelEv = hook.subscription('cancelled', fp.state.subs[A]); await w.webhook(cancelEv, 'c1');
  assert.equal((await mandates(db, u))[0].status, 'cancelled');
  // events delivered late / out of order
  assert.deepEqual((await w.webhook(hook.subscription('activated', fp.state.subs[A]), 'late1')).outcomes, ['mandate_ignored']);
  assert.deepEqual((await w.webhook(hook.subscription('authenticated', fp.state.subs[A]), 'late2')).outcomes, ['mandate_ignored']);
  assert.equal((await mandates(db, u))[0].status, 'cancelled');
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, false);
  // a renewal that was charged just before the cancellation, reported late
  const before = await expiryOf(db, u);
  const pay = fp.state.charge(A, { start: before, end: addMonth(before) });
  const late = await w.webhook(hook.subscriptionCharged(fp.state.subs[A], pay), 'late3');
  assert.deepEqual(late.outcomes, ['applied']);
  assert.equal(await expiryOf(db, u), addMonth(before) - (addMonth(before) % 1000), 'the paid month is added right after the previous one (whole seconds)');
  assert.equal((await mandates(db, u))[0].status, 'cancelled', 'still cancelled');
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, false);
  assert.deepEqual((await w.webhook(hook.subscriptionCharged(fp.state.subs[A], pay), 'late4')).outcomes, ['duplicate']);
  await db.close();
});

test('17. consent is persisted with who, when, plan, terms version, wording fingerprint, provider mandate, and the cancellation with the provider\'s confirmation; it is OFF by default', async () => {
  const { db, fp, w, u } = await setup();
  // off by default: a one-time purchase creates no consent and no mandate; auto-renew without the explicit flag is refused
  await co(w, u, 'one_time'); assert.equal((await db.q(`select count(*)::int n from auto_renew_consents`))[0].n, 0); assert.equal((await db.q(`select count(*)::int n from payment_mandates`))[0].n, 0);
  assert.equal((await co(w, u, 'auto_renew', {})).body.error, 'auto_renew_consent_required');
  assert.equal((await co(w, u, 'auto_renew', { auto_renew_consent: 'yes', consent_version: CONSENT_VERSION, terms_version: TERMS_VERSION })).body.error, 'auto_renew_consent_required', 'only a literal true counts');
  assert.equal((await co(w, u, 'auto_renew', { ...AR, consent_version: 'autorenew-old' })).body.error, 'terms_outdated', 'consent to older wording is not consent to this');
  assert.equal(subsMade(fp), 0);
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id;
  const c = (await db.q(`select * from auto_renew_consents where user_id=$1`, [u]))[0];
  assert.equal(c.plan_id, 'CCU_MONTHLY'); assert.equal(c.plan_version, 1); assert.equal(c.terms_version, TERMS_VERSION); assert.equal(c.consent_version, CONSENT_VERSION);
  assert.equal(c.consent_text_sha256, await sha256Hex(CONSENT_TEXT)); assert.equal(c.provider_ref, A); assert.ok(c.consented_at);
  assert.match(CONSENT_TEXT, /580/);
  await activate(fp, w, A);
  await assert.rejects(() => db.q(`update auto_renew_consents set consent_version='x' where id=$1`, [c.id]), /immutable/);
  await assert.rejects(() => db.q(`delete from auto_renew_consents where id=$1`, [c.id]), /cannot be deleted/);
  await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'user@example.com' });
  fp.state.subs[A].status = 'cancelled'; await w.webhook(hook.subscription('cancelled', fp.state.subs[A]));
  const v = (await db.q(`select * from auto_renew_consent_status where user_id=$1`, [u]))[0];
  assert.equal(v.consent_status, 'cancelled'); assert.ok(v.cancelled_at); assert.ok(v.provider_confirmed_at); assert.equal(v.provider_mandate_ref, A); assert.equal(v.consent_id, c.id);
  const ev = (await db.q(`select e.event from payment_mandate_events e join payment_mandates m on m.id=e.mandate_id where m.user_id=$1 order by e.id`, [u])).map((x) => x.event);
  for (const need of ['consent_recorded', 'provider_subscription_created', 'activated_on_charge', 'cancel_confirmed_by_provider', 'provider_cancelled']) assert.ok(ev.includes(need), 'history has ' + need + ' in ' + ev.join(','));
  await db.close();
});
