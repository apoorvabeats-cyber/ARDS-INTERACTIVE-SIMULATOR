import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEntitlement, readConfig, betaState, paidState } from './entitlement.mjs';
import { startTrial, heartbeat, pauseTrial, newRow, MAX_CREDIT } from './trial.mjs';
import { applyEvent, checkPayment, verifyCheckoutSignature, verifyWebhookSignature, hmacHex, extendExpiry, addMonthUtc, normaliseRazorpay, maskMethod } from './payments.mjs';
import { mapGoogle, mapApple } from './stores.mjs';

const T0 = Date.parse('2026-12-10T10:00:00Z'), S = 1000, DAY = 86400000, LIMIT = 900;
const iso = (n) => new Date(n).toISOString();
const cfgRow = (o = {}) => ({ beta_program_active: true, beta_access_mode: 'open', plan_price_paise: 58000, trial_seconds: 900, grace_days: 3, plan_period_days: 30, ...o });
const approved = (o = {}) => ({ access_status: 'approved', beta_selected: false, ...o });
const sub = (o = {}) => ({ verification_status: 'verified', subscription_status: 'active', expiry_date: iso(T0 + 10 * DAY), platform: 'web', auto_renew_status: false, mandate_status: 'none', ...o });
const ent = (o = {}) => resolveEntitlement({ now: T0, config: cfgRow(), beta: null, subscriptions: [], trial: null, ledgerSeconds: 0, ...o });
const CFG = { planId: 'CCU_MONTHLY', periodDays: 30, graceDays: 3 };

/* ------------------------------------------------------------------ order of entitlement */
test('paid beats beta beats trial beats nothing', () => {
  assert.equal(ent({ subscriptions: [sub()], beta: approved() }).access, 'paid');
  assert.equal(ent({ beta: approved() }).access, 'beta');
  assert.equal(ent().access, 'trial');
  assert.equal(ent({ trial: { trial_status: 'expired', seconds_used: 900 } }).access, 'none');
  assert.equal(ent({ trial: { trial_status: 'expired', seconds_used: 900 } }).subscriptionRequired, true);
});
test('beta doctors never get a trial, with or without beta running', () => {
  const on = ent({ beta: approved() }); assert.equal(on.access, 'beta'); assert.equal(on.trial.running, false);
  const off = ent({ beta: approved(), config: cfgRow({ beta_program_active: false }) });
  assert.equal(off.access, 'none'); assert.equal(off.trial.eligible, false); assert.equal(off.reason, 'beta_ended');
});

/* ------------------------------------------------------------------ beta */
test('15 approved doctor with beta on gets beta access', () => assert.equal(ent({ beta: approved() }).access, 'beta'));
test('16 approved doctor with beta off has no beta entitlement', () => { const e = ent({ beta: approved(), config: cfgRow({ beta_program_active: false }) }); assert.equal(e.beta.entitled, false); assert.equal(e.access, 'none'); });
test('17 an unapproved doctor never receives beta access', () => { for (const s of ['pending', 'rejected', undefined]) assert.equal(ent({ beta: s ? { access_status: s, beta_selected: true } : null }).beta.entitled, false); });
test('18 selected mode restricts beta to selected doctors', () => {
  const c = cfgRow({ beta_access_mode: 'selected' });
  assert.equal(ent({ config: c, beta: approved({ beta_selected: false }) }).beta.entitled, false);
  assert.equal(ent({ config: c, beta: approved({ beta_selected: true }) }).beta.entitled, true);
  assert.equal(ent({ config: cfgRow({ beta_access_mode: 'closed' }), beta: approved({ beta_selected: true }) }).beta.entitled, false);
});
test('19 reactivating beta restores eligible doctors, using the same untouched records', () => {
  const rec = approved(), off = ent({ beta: rec, config: cfgRow({ beta_program_active: false }) }), on = ent({ beta: rec, config: cfgRow({ beta_program_active: true }) });
  assert.equal(off.access, 'none'); assert.equal(on.access, 'beta'); assert.deepEqual(rec, approved());
});
test('20 beta shutdown reads the records and never changes them', () => {
  const rec = Object.freeze(approved({ beta_selected: true })); assert.doesNotThrow(() => ent({ beta: rec, config: cfgRow({ beta_program_active: false }) }));
});
test('21 paid subscribers keep access after beta closes', () => {
  assert.equal(ent({ beta: approved(), subscriptions: [sub()], config: cfgRow({ beta_program_active: false }) }).access, 'paid');
});
test('scheduled closure uses the server clock and shows the notice before it', () => {
  const c = cfgRow({ beta_shutdown_effective_at: iso(T0 + 3 * DAY), beta_shutdown_message: 'Beta ends on [date].' });
  const before = ent({ config: c, beta: approved() }); assert.equal(before.access, 'beta'); assert.match(before.beta.closing.message, /2026-12-13/);
  const after = resolveEntitlement({ now: T0 + 3 * DAY, config: c, beta: approved(), subscriptions: [], trial: null, ledgerSeconds: 0 }); assert.equal(after.access, 'none'); assert.equal(after.beta.reason, 'beta_closed');
  const start = ent({ config: cfgRow({ beta_start_date: iso(T0 + DAY) }), beta: approved() }); assert.equal(start.beta.entitled, false);
});

/* ------------------------------------------------------------------ trial accounting */
const run = (steps) => { let row = null; const log = []; for (const [at, kind, sid] of steps) { const now = T0 + at * S; let r; if (kind === 'start') r = startTrial(row, { now, sessionId: sid || 'A', limit: LIMIT, userId: 'u1' }); else if (kind === 'beat') r = heartbeat(row, { now, sessionId: sid || 'A', limit: LIMIT }); else r = pauseTrial(row, { now, sessionId: sid || 'A', limit: LIMIT }); if (r.row) row = r.row; log.push(r); } return { row, log }; };
test('the clock starts at the first call and counts the gaps between beats', () => {
  const { row } = run([[0, 'start'], [15, 'beat'], [30, 'beat'], [45, 'beat']]);
  assert.equal(row.seconds_used, 45); assert.equal(row.trial_status, 'running');
});
test('8 backgrounding pauses the timer; 9 returning resumes it', () => {
  const { row } = run([[0, 'start'], [15, 'beat'], [20, 'pause'], [500, 'start'], [515, 'beat']]);
  assert.equal(row.seconds_used, 20 + 15, 'only foreground time counts');
});
test('10 sign out keeps the balance; 11 a refresh keeps it too', () => {
  const a = run([[0, 'start'], [30, 'pause']]); assert.equal(a.row.seconds_used, 30); assert.equal(a.row.trial_status, 'paused');
  const b = startTrial(a.row, { now: T0 + 9999 * S, sessionId: 'B', limit: LIMIT, userId: 'u1' }); assert.equal(b.row.seconds_used, 30);
});
test('12 and 13 the balance lives on the server row, so new devices and cleared storage see the same number', () => {
  const a = run([[0, 'start'], [40, 'pause']]).row, view = ent({ trial: a });
  assert.equal(view.trial.remainingSeconds, 860);
  const other = startTrial(a, { now: T0 + 5000 * S, sessionId: 'phone-2', limit: LIMIT, userId: 'u1' }); assert.equal(other.row.seconds_used, 40);
});
test('14 the trial ends after 900 seconds of accumulated use', () => {
  const steps = [[0, 'start']]; for (let i = 1; i <= 60; i += 1) steps.push([i * 15, 'beat']);
  const { row, log } = run(steps); assert.equal(row.seconds_used, 900); assert.equal(row.trial_status, 'expired');
  assert.equal(ent({ trial: row }).access, 'none');
  assert.equal(log.at(-1).expired, true);
  assert.equal(startTrial(row, { now: T0 + 99999 * S, sessionId: 'Z', limit: LIMIT, userId: 'u1' }).error, 'expired');
});
test('a client cannot say how much time passed: a long silence is credited at most one beat', () => {
  const { row } = run([[0, 'start'], [3600, 'beat']]); assert.equal(row.seconds_used, MAX_CREDIT);
  const rapid = run([[0, 'start'], [1, 'beat'], [1, 'beat'], [1, 'beat']]); assert.equal(rapid.row.seconds_used, 1, 'replayed beats credit nothing');
  assert.equal(heartbeat(run([[0, 'start']]).row, { now: T0 - 5000, sessionId: 'A', limit: LIMIT }).row.seconds_used, 0, 'a clock that runs backwards credits nothing');
});
test('two tabs or two phones never double count: only the newest session is credited', () => {
  let r = startTrial(null, { now: T0, sessionId: 'tab1', limit: LIMIT, userId: 'u1' }).row;
  r = startTrial(r, { now: T0 + 10 * S, sessionId: 'tab2', limit: LIMIT, userId: 'u1' }).row;          // tab 2 takes over at 10 s: tab 1's slice is closed
  assert.equal(r.seconds_used, 10);
  assert.equal(heartbeat(r, { now: T0 + 25 * S, sessionId: 'tab1', limit: LIMIT }).error, 'session_superseded');
  r = heartbeat(r, { now: T0 + 25 * S, sessionId: 'tab2', limit: LIMIT }).row; assert.equal(r.seconds_used, 25);
  assert.equal(pauseTrial(r, { now: T0 + 26 * S, sessionId: 'tab1', limit: LIMIT }).ignored, true, 'an old tab cannot pause the new one');
});
test('starting twice with the same session is safe', () => {
  const a = startTrial(null, { now: T0, sessionId: 'A', limit: LIMIT, userId: 'u1' }); const b = startTrial(a.row, { now: T0, sessionId: 'A', limit: LIMIT, userId: 'u1' });
  assert.equal(b.already, true); assert.equal(b.row.seconds_used, 0); assert.equal(b.row.trial_started_at, a.row.trial_started_at);
});
test('deleting the account and registering again does not reset the trial (email ledger)', () => {
  const fresh = startTrial(null, { now: T0, sessionId: 'A', limit: LIMIT, userId: 'u2', ledgerSeconds: 880 });
  assert.equal(fresh.row.seconds_used, 880); assert.equal(ent({ trial: fresh.row, ledgerSeconds: 880 }).trial.remainingSeconds, 20);
  assert.equal(ent({ ledgerSeconds: 900 }).access, 'none');
});
test('the trial limit is read from configuration', () => assert.equal(ent({ config: cfgRow({ trial_seconds: 600 }) }).trial.limitSeconds, 600));

/* ------------------------------------------------------------------ subscription */
test('25 an expired subscription revokes access, even if no webhook arrived', () => {
  const old = sub({ expiry_date: iso(T0 - 1) }); assert.equal(ent({ subscriptions: [old], trial: { trial_status: 'expired', seconds_used: 900 } }).access, 'none');
});
test('24 a pending or unverified purchase grants nothing', () => {
  for (const s of [sub({ subscription_status: 'pending' }), sub({ verification_status: 'pending' }), sub({ verification_status: 'failed' }), sub({ subscription_status: 'on_hold' })])
    assert.equal(paidState([s], T0).active, false);
});
test('26 refunds and revocations remove access; a grace period keeps it', () => {
  for (const st of ['refunded', 'revoked', 'expired']) assert.equal(paidState([sub({ subscription_status: st })], T0).active, false);
  assert.equal(paidState([sub({ subscription_status: 'in_grace', expiry_date: iso(T0 - DAY), grace_until: iso(T0 + 2 * DAY) })], T0).active, true);
  assert.equal(paidState([sub({ subscription_status: 'in_grace', expiry_date: iso(T0 - 5 * DAY), grace_until: iso(T0 - DAY) })], T0).active, false);
});
const pay = (o = {}) => ({ id: 'pay_1', order_id: 'order_1', amount: 58000, currency: 'INR', status: 'captured', notes: { user_id: 'u1' }, ...o });
const exp = (o = {}) => ({ amountPaise: 58000, currency: 'INR', orderId: 'order_1', userId: 'u1', ...o });
test('22 a verified 580 rupee payment grants access', () => {
  assert.deepEqual(checkPayment({ payment: pay(), expected: exp() }), { ok: true, code: 'captured' });
  const { sub: s } = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'pay_1', userId: 'u1', purchaseReference: 'order_1', autoRenew: false }, now: T0, cfg: CFG });
  assert.equal(ent({ subscriptions: [s] }).access, 'paid'); assert.equal(s.expiry_date, iso(addMonthUtc(T0)), 'one calendar month');
});
test('23 invalid payments grant nothing: wrong amount, currency, order, user, status', () => {
  for (const [p, code] of [[pay({ amount: 100 }), 'amount_mismatch'], [pay({ currency: 'USD' }), 'currency_mismatch'], [pay({ order_id: 'order_x' }), 'order_mismatch'], [pay({ notes: { user_id: 'someone-else' } }), 'user_mismatch'], [pay({ notes: {} }), 'user_mismatch'], [pay({ status: 'failed' }), 'failed'], [null, 'no_payment']])
    { const r = checkPayment({ payment: p, expected: exp() }); assert.equal(r.ok, false, code); assert.equal(r.code, code); }
});
test('24 an authorised-but-not-captured payment is pending and grants nothing', () => assert.deepEqual(checkPayment({ payment: pay({ status: 'authorized' }), expected: exp() }), { ok: false, code: 'pending' }));
test('27 renewal extends from the current expiry, not from today', () => {
  let s = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'p1', userId: 'u1', purchaseReference: 'sub_1', autoRenew: true }, now: T0, cfg: CFG }).sub;
  s = applyEvent({ sub: s, seen: new Set(['p1']), event: { type: 'payment_captured', paymentId: 'p2', userId: 'u1', purchaseReference: 'sub_1', autoRenew: true }, now: T0 + 20 * DAY, cfg: CFG }).sub;
  assert.equal(s.expiry_date, iso(addMonthUtc(addMonthUtc(T0))));
  assert.equal(extendExpiry(T0 - DAY, T0), addMonthUtc(T0), 'an expired plan restarts from today');
});
test('34 a repeated webhook does not extend the subscription twice', () => {
  const seen = new Set(); const ev = { type: 'payment_captured', paymentId: 'p1', userId: 'u1', purchaseReference: 'o', autoRenew: false };
  const a = applyEvent({ sub: null, seen, event: ev, now: T0, cfg: CFG }); const b = applyEvent({ sub: a.sub, seen, event: ev, now: T0 + S, cfg: CFG });
  assert.equal(b.duplicate, true); assert.equal(b.sub.expiry_date, a.sub.expiry_date);
});
test('30 a one-time payment never creates a mandate; 31 auto-renewal needs the explicit flag', () => {
  const once = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'p1', userId: 'u1', purchaseReference: 'o', autoRenew: false }, now: T0, cfg: CFG }).sub;
  assert.equal(once.mandate_status, 'none'); assert.equal(once.auto_renew_status, false);
  const unset = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'p2', userId: 'u1', purchaseReference: 'o2' }, now: T0, cfg: CFG }).sub;
  assert.equal(unset.auto_renew_status, false); assert.equal(unset.mandate_status, 'none');
  const opted = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'p3', userId: 'u1', purchaseReference: 's', autoRenew: true }, now: T0, cfg: CFG }).sub;
  assert.equal(opted.mandate_status, 'active'); assert.equal(opted.auto_renew_status, true);
});
test('32 cancelling stops renewals; 33 access lasts until the paid expiry', () => {
  let s = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'p1', userId: 'u1', purchaseReference: 's', autoRenew: true }, now: T0, cfg: CFG }).sub;
  s = applyEvent({ sub: s, event: { type: 'cancelled' }, now: T0 + 5 * DAY, cfg: CFG }).sub;
  assert.equal(s.auto_renew_status, false); assert.equal(s.mandate_status, 'cancelled'); assert.equal(s.subscription_status, 'active');
  assert.equal(resolveEntitlement({ now: T0 + 20 * DAY, config: cfgRow(), subscriptions: [s], trial: { trial_status: 'expired', seconds_used: 900 }, ledgerSeconds: 0 }).access, 'paid');
  assert.equal(resolveEntitlement({ now: T0 + 31 * DAY, config: cfgRow(), subscriptions: [s], trial: { trial_status: 'expired', seconds_used: 900 }, ledgerSeconds: 0 }).access, 'none');
});
test('failed web renewal never extends access, a halted mandate keeps the paid days, a reversal removes access', () => {
  let s = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'p1', userId: 'u1', purchaseReference: 's', autoRenew: true }, now: T0, cfg: CFG }).sub;
  const g = applyEvent({ sub: s, event: { type: 'renewal_failed' }, now: T0 + 30 * DAY, cfg: CFG }).sub;
  assert.equal(g.subscription_status, 'active'); assert.equal(g.expiry_date, s.expiry_date); assert.equal(g.grace_until, null);   // nothing extended, no web grace
  assert.equal(paidState([g], T0 + 29 * DAY).active, true); assert.equal(paidState([g], T0 + 31 * DAY).active, false);
  const h = applyEvent({ sub: s, event: { type: 'halted' }, now: T0 + 2 * DAY, cfg: CFG }).sub; assert.equal(h.mandate_status, 'halted'); assert.equal(h.subscription_status, 'active');
  const r = applyEvent({ sub: s, event: { type: 'refunded' }, now: T0 + 2 * DAY, cfg: CFG }).sub; assert.equal(paidState([r], T0 + 2 * DAY + 1).active, false);
  const v = applyEvent({ sub: s, event: { type: 'revoked' }, now: T0 + 2 * DAY, cfg: CFG }).sub; assert.equal(paidState([v], T0 + 2 * DAY + 1).active, false);
});
test('store platforms keep their own grace period on a failed renewal', () => {
  const s = applyEvent({ sub: null, event: { type: 'payment_captured', paymentId: 'g1', userId: 'u1', purchaseReference: 'tok', platform: 'google', expiryMs: T0 + 30 * DAY }, now: T0, cfg: CFG }).sub;
  const g = applyEvent({ sub: s, event: { type: 'renewal_failed' }, now: T0 + 30 * DAY, cfg: CFG }).sub;
  assert.equal(g.subscription_status, 'in_grace'); assert.equal(g.grace_until, iso(T0 + 33 * DAY));
});
test('a failed first payment grants nothing and a store purchase can be restored', () => {
  const f = applyEvent({ sub: null, event: { type: 'payment_failed', paymentId: 'p1', userId: 'u1', purchaseReference: 'o' }, now: T0, cfg: CFG }).sub; assert.equal(paidState([f], T0).active, false);
  const base = applyEvent({ sub: null, event: { type: 'pending', userId: 'u1', purchaseReference: 'tok', platform: 'google_play' }, now: T0, cfg: CFG }).sub;
  const back = applyEvent({ sub: base, event: { type: 'restored', expiryMs: T0 + 10 * DAY, autoRenew: true }, now: T0, cfg: CFG }).sub;
  assert.equal(paidState([back], T0).active, true);
});

/* ------------------------------------------------------------------ signatures */
test('checkout and webhook signatures are verified with the secret and reject forgeries', async () => {
  const secret = 'test_secret_not_real', sig = await hmacHex(secret, 'order_1|pay_1');
  assert.equal(await verifyCheckoutSignature({ kind: 'order', orderId: 'order_1', paymentId: 'pay_1', signature: sig, secret }), true);
  assert.equal(await verifyCheckoutSignature({ kind: 'order', orderId: 'order_1', paymentId: 'pay_2', signature: sig, secret }), false);
  assert.equal(await verifyCheckoutSignature({ kind: 'order', orderId: 'order_1', paymentId: 'pay_1', signature: sig, secret: 'other' }), false);
  assert.equal(await verifyCheckoutSignature({ kind: 'order', orderId: 'order_1', paymentId: 'pay_1', signature: '', secret }), false);
  const s2 = await hmacHex(secret, 'pay_9|sub_9'); assert.equal(await verifyCheckoutSignature({ kind: 'subscription', subscriptionId: 'sub_9', paymentId: 'pay_9', signature: s2, secret }), true);
  const body = '{"event":"payment.captured"}', ws = await hmacHex(secret, body);
  assert.equal(await verifyWebhookSignature(body, ws, secret), true); assert.equal(await verifyWebhookSignature(body + ' ', ws, secret), false); assert.equal(await verifyWebhookSignature(body, ws, ''), false);
});
test('Razorpay webhook events become normalised events, and card data is masked', () => {
  const ev = normaliseRazorpay({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 58000, currency: 'INR', method: 'card', card: { last4: '4242', network: 'Visa' }, notes: { user_id: 'u1' } } } } });
  assert.equal(ev[0].type, 'payment_captured'); assert.equal(ev[0].userId, 'u1'); assert.equal(ev[0].method, 'card ****4242 Visa');
  assert.equal(normaliseRazorpay({ event: 'something.else', payload: {} }).length, 0);
  assert.deepEqual(normaliseRazorpay({ event: 'subscription.cancelled', payload: { subscription: { entity: { id: 'sub_1', status: 'cancelled', notes: { user_id: 'u1' } } } } }).map((e) => [e.type, e.event, e.ref]), [['mandate', 'cancelled', 'sub_1']]);
  const rf = normaliseRazorpay({ event: 'refund.processed', created_at: 1800000000, payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_1', amount: 58000, status: 'processed' } }, payment: { entity: { id: 'pay_1' } } } })[0];
  assert.deepEqual([rf.type, rf.refundId, rf.paymentId, rf.amount, rf.status], ['refund_update', 'rfnd_1', 'pay_1', 58000, 'processed']);
  const d = normaliseRazorpay({ event: 'payment.dispute.lost', payload: { dispute: { entity: { id: 'disp_1', payment_id: 'pay_1', status: 'lost' } }, payment: { entity: { id: 'pay_1' } } } })[0];
  assert.deepEqual([d.type, d.disputeId, d.paymentId, d.eventName], ['dispute', 'disp_1', 'pay_1', 'payment.dispute.lost']);
  const ch = normaliseRazorpay({ event: 'subscription.charged', payload: { subscription: { entity: { id: 'sub_1', current_start: 1800000000, current_end: 1802678400 } }, payment: { entity: { id: 'pay_2', order_id: 'order_2', amount: 58000, currency: 'INR', method: 'upi' } } } })[0];
  assert.deepEqual([ch.type, ch.subscriptionRef, ch.paymentId, ch.periodHint.start, ch.periodHint.end], ['payment_captured', 'sub_1', 'pay_2', 1800000000, 1802678400]);
  assert.deepEqual(normaliseRazorpay({ event: 'subscription.pending', payload: { subscription: { entity: { id: 'sub_1', status: 'pending' } } } }).map((e) => e.type), ['mandate', 'renewal_failed']);
  for (const e of ['subscription.updated', 'subscription.paused', 'subscription.resumed']) assert.equal(normaliseRazorpay({ event: e, payload: { subscription: { entity: { id: 'sub_1' } } } }).length, 0);
  assert.equal(maskMethod({ method: 'card', card: { last4: '4242 9999' } }), 'card ****9999');
});

/* ------------------------------------------------------------------ stores */
test('Google Play states map to events; the account must match; cancelled stays paid until expiry', () => {
  const R = (state, extra = {}) => ({ subscriptionState: state, lineItems: [{ productId: 'CCU_MONTHLY', expiryTime: iso(T0 + 5 * DAY), autoRenewingPlan: { autoRenewEnabled: true } }], externalAccountIdentifiers: { obfuscatedExternalAccountId: 'acct' }, ...extra });
  assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_ACTIVE'), { expectedAccountId: 'acct' }).type, 'payment_captured');
  assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_CANCELED')).cancelled, true);
  assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_IN_GRACE_PERIOD')).type, 'renewal_failed'); assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_ON_HOLD')).type, 'on_hold');
  assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_PENDING')).type, 'pending'); assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_EXPIRED')).type, 'expired');
  assert.equal(mapGoogle(R('SUBSCRIPTION_STATE_ACTIVE'), { expectedAccountId: 'not-me' }).accountMatches, false);
  assert.equal(mapGoogle({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: 'OTHER' }] }).type, 'ignore');
});
test('Apple transactions map to events: renewal, refund, revoke, grace, billing retry, expiry', () => {
  const tx = (o = {}) => ({ productId: 'CCU_MONTHLY', transactionId: 't1', originalTransactionId: 'o1', expiresDate: T0 + 5 * DAY, appAccountToken: 'ABC', ...o });
  assert.equal(mapApple(tx(), { autoRenewStatus: 1 }, { now: T0, expectedAccountToken: 'abc' }).type, 'payment_captured');
  assert.equal(mapApple(tx({ revocationDate: T0, revocationReason: 0 }), null, { now: T0 }).type, 'refunded');
  assert.equal(mapApple(tx({ revocationDate: T0, revocationReason: 1 }), null, { now: T0 }).type, 'revoked');
  assert.equal(mapApple(tx({ expiresDate: T0 - 1 }), { gracePeriodExpiresDate: T0 + DAY }, { now: T0 }).type, 'renewal_failed');
  assert.equal(mapApple(tx({ expiresDate: T0 - 1 }), { isInBillingRetryPeriod: true }, { now: T0 }).type, 'on_hold');
  assert.equal(mapApple(tx({ expiresDate: T0 - 1 }), null, { now: T0 }).type, 'expired');
  assert.equal(mapApple(tx(), null, { now: T0, expectedAccountToken: 'someone-else' }).accountMatches, false);
  assert.equal(mapApple(tx({ productId: 'X' }), null).type, 'ignore');
});
test('29 one subscription unlocks the same account on every platform', () => {
  const g = applyEvent({ sub: null, event: { type: 'payment_captured', userId: 'u1', platform: 'google_play', purchaseReference: 'tok', expiryMs: T0 + 9 * DAY, paymentId: 'g1' }, now: T0, cfg: CFG }).sub;
  assert.equal(ent({ subscriptions: [g] }).access, 'paid'); assert.equal(g.expiry_date, iso(T0 + 9 * DAY), 'the store sets the expiry');
});
test('the plan is one monthly product at 580 rupees, read from configuration', () => {
  const e = ent(); assert.deepEqual(e.plan, { id: 'CCU_MONTHLY', pricePaise: 58000, currency: 'INR', periodDays: 30 });
  assert.equal(readConfig(cfgRow({ plan_price_paise: 59900 })).plan.pricePaise, 59900);
});
