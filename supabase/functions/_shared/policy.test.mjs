// Policy tests for the non-refundable one-month plan. Pure logic only: these do not prove live Razorpay, Google Play or Apple billing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolveEntitlement } from './entitlement.mjs';
import { applyEvent, extendExpiry, addMonthUtc, checkPayment, normaliseRazorpay } from './payments.mjs';
import { CONSENT_TEXT, CONSENT_VERSION, TERMS_VERSION } from './policy.mjs';

const T0 = Date.parse('2026-12-10T10:00:00Z'), DAY = 86400000;
const M1 = addMonthUtc(T0), M2 = addMonthUtc(M1);          // one and two calendar months after T0
const iso = (n) => new Date(n).toISOString();
const CFG = { planId: 'CCU_MONTHLY', periodDays: 30, graceDays: 3 };
const cfgRow = () => ({ beta_program_active: true, beta_access_mode: 'open', plan_price_paise: 58000, trial_seconds: 900, grace_days: 3, plan_period_days: 30 });
const cap = (sub, id, now, extra = {}) => applyEvent({ sub, event: { type: 'payment_captured', paymentId: id, userId: 'u1', purchaseReference: 'ref', ...extra }, now, cfg: CFG });
const ent = (subs, now, extra = {}) => resolveEntitlement({ now, config: cfgRow(), beta: null, subscriptions: subs, trial: { trial_status: 'expired', seconds_used: 900 }, ledgerSeconds: 0, ...extra });
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('1 a verified Rs 580 payment grants exactly one month', () => {
  const s = cap(null, 'pay_1', T0, { autoRenew: false }).sub;
  assert.equal(s.expiry_date, iso(M1)); assert.equal(ent([s], M1 - DAY).access, 'paid'); assert.equal(ent([s], M1 + DAY).access, 'none');
  assert.equal(checkPayment({ payment: { status: 'captured', amount: 58000, currency: 'INR' }, expected: { amountPaise: 58000, currency: 'INR' } }).ok, true);
  assert.equal(checkPayment({ payment: { status: 'captured', amount: 100, currency: 'INR' }, expected: { amountPaise: 58000, currency: 'INR' } }).ok, false);   // the amount is the server's, never the browser's
});
test('2 auto-renew off: no mandate, nothing to charge later, access then ends', () => {
  const s = cap(null, 'pay_1', T0, { autoRenew: false }).sub;
  assert.equal(s.auto_renew_status, false); assert.equal(s.mandate_status, 'none');
  assert.equal(ent([s], M1 + DAY).subscriptionRequired, true);
});
test('3 auto-renew needs explicit consent (server and screen)', () => {
  // behaviour is proved in tests/db (consent persistence, off by default); these are cheap guards that the entry points still route through that code
  assert.match(read('./payflow.mjs'), /body\.auto_renew_consent !== true\) return \{ status: 400, body: \{ error: "auto_renew_consent_required" \} \}/);
  assert.match(read('../create-payment-order/index.ts'), /accept_terms !== true/); assert.match(read('../create-payment-order/index.ts'), /beginCheckout/);
  assert.match(CONSENT_TEXT, /580/); assert.ok(CONSENT_VERSION && TERMS_VERSION);
  const ui = read('../../../critical-care-universe/auth/access.js');
  assert.match(ui, /id="caConsent"/); assert.match(ui, /auto_renew_consent: mode === "auto_renew"/); assert.match(ui, /value="one_time" checked/);     // off by default
  assert.ok(ui.includes(CONSENT_TEXT), 'the wording the person ticks is the wording whose fingerprint is stored');
});
test('4 a successful auto-renewal extends from the paid-through date', () => {
  const a = cap(null, 'pay_1', T0, { autoRenew: true }).sub;
  const b = cap(a, 'pay_2', M1, { autoRenew: true });
  assert.equal(b.sub.expiry_date, iso(M2)); assert.equal(b.sub.auto_renew_status, true);
});
test('5 a failed renewal does not extend and starts no web grace', () => {
  const a = cap(null, 'pay_1', T0, { autoRenew: true }).sub;
  const f = applyEvent({ sub: a, event: { type: 'renewal_failed' }, now: M1, cfg: CFG }).sub;
  assert.equal(f.expiry_date, a.expiry_date); assert.equal(f.grace_until, null);
  assert.equal(ent([f], M1 + 1).access, 'none');
  assert.match(read('../_shared/payio.ts'), /your access has not been extended/);      // and the database-level proof is tests/db 18c
});
test('6 turning auto-renew off keeps access until expiry', () => {
  const a = cap(null, 'pay_1', T0, { autoRenew: true }).sub;
  const c = applyEvent({ sub: a, event: { type: 'cancelled' }, now: T0 + 5 * DAY, cfg: CFG }).sub;
  assert.equal(c.auto_renew_status, false); assert.equal(c.expiry_date, a.expiry_date);
  assert.equal(ent([c], M1 - DAY).access, 'paid'); assert.equal(ent([c], M1 + DAY).access, 'none');
});
test('7 manual renewal grants the next period, early or after expiry', () => {
  const a = cap(null, 'pay_1', T0, {}).sub;
  assert.equal(cap(a, 'pay_2', T0 + 10 * DAY).sub.expiry_date, iso(M2));                          // early: stacks after the paid-through date
  const late = M1 + 10 * DAY;
  assert.equal(cap(a, 'pay_3', late).sub.expiry_date, iso(addMonthUtc(late)));                    // late: a fresh month from the payment
  assert.equal(extendExpiry(M1, T0 + 10 * DAY), M2);
});
test('8 a duplicate webhook or callback never extends twice', () => {
  const seen = new Set(), ev = { type: 'payment_captured', paymentId: 'pay_1', userId: 'u1', purchaseReference: 'ref' };
  const a = applyEvent({ sub: null, seen, event: ev, now: T0, cfg: CFG }), b = applyEvent({ sub: a.sub, seen, event: ev, now: T0 + 1000, cfg: CFG });
  assert.equal(b.duplicate, true); assert.equal(b.sub.expiry_date, a.sub.expiry_date);
  // the real proof (duplicates, retries, concurrency against PostgreSQL) is tests/db/payment-atomicity.test.mjs; these only check the entry points still use it
  assert.match(read('../_shared/payio.ts'), /event_key/);
  assert.match(read('../payment-webhook/index.ts'), /processWebhook/);
  assert.match(read('../_shared/payflow.mjs'), /ccu_settle_payment/);
});
test('9 pending, created, failed and unverified payments never grant access', () => {
  const p = applyEvent({ sub: null, event: { type: 'pending', userId: 'u1', purchaseReference: 'r', autoRenew: true }, now: T0, cfg: CFG }).sub;
  const f = applyEvent({ sub: null, event: { type: 'payment_failed', userId: 'u1', purchaseReference: 'r' }, now: T0, cfg: CFG }).sub;
  assert.equal(ent([p], T0).access, 'none'); assert.equal(ent([f], T0).access, 'none');
  assert.equal(ent([{ verification_status: 'pending', subscription_status: 'active', expiry_date: iso(T0 + DAY) }], T0).access, 'none');
  assert.equal(checkPayment({ payment: { status: 'authorized', amount: 58000, currency: 'INR' }, expected: { amountPaise: 58000, currency: 'INR' } }).ok, false);
});
test('10 no routine refund controls are exposed anywhere', () => {
  const admin = read('../admin-access/index.ts'); assert.doesNotMatch(admin, /action === "refund"|\/refund"|refund_requested|`\/payments\/\$\{[^}]+\}\/refund/);
  const page = read('../../../critical-care-universe/admin/index.html'); assert.doesNotMatch(page, /action:\s*"refund"|data-refund|>Refund</i);
  const ui = read('../../../critical-care-universe/auth/access.js'); assert.doesNotMatch(ui, /cancel any time|cancel anytime|money back|full refund|partial refund|get a refund|request a refund/i);
  const terms = read('../../../critical-care-universe/legal/subscription.html'); assert.doesNotMatch(terms, /cancel any ?time[^.]*refund|pro-?rata|partial refund|within \d+ days[^.]*refund/i);
  for (const f of readdirSync(new URL('..', import.meta.url))) { try { assert.doesNotMatch(read('../' + f + '/index.ts'), /\/refund"|createRefund/); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'EISDIR') throw e; } }
});
test('11 legally required reversals and chargebacks can still be recorded', () => {
  const a = cap(null, 'pay_1', T0, {}).sub;
  const r = applyEvent({ sub: a, event: { type: 'refunded' }, now: T0 + DAY, cfg: CFG }).sub;                      // store platforms
  assert.equal(ent([r], T0 + DAY + 1).access, 'none');
  const rf = normaliseRazorpay({ event: 'refund.processed', payload: { refund: { entity: { id: 'rf_1', payment_id: 'pay_1', amount: 58000, status: 'processed' } } } })[0];
  assert.equal(rf.type, 'refund_update'); assert.equal(rf.status, 'processed');
  assert.equal(normaliseRazorpay({ event: 'payment.dispute.lost', payload: { dispute: { entity: { id: 'disp_1', payment_id: 'pay_1' } } } })[0].type, 'dispute');
  const flow = read('../_shared/payflow.mjs'); assert.match(flow, /ccu_record_reversal/); assert.match(flow, /ccu_record_dispute/);       // behaviour: tests/db/reversals.test.mjs
  assert.match(read('../_shared/storeflow.mjs'), /ccu_store_reverse|reverseStoreOrder/); assert.match(read('../_shared/payio.ts'), /reversal/);   // store reversals: storeflow.mjs -> SQL ccu_store_reverse (behaviour: tests/db/store-billing.test.mjs)
  assert.match(read('../../../critical-care-universe/admin/index.html'), /provider or an app store requires/);
});
test('12 beta and the 15-minute trial are unchanged by the payment policy', () => {
  assert.equal(resolveEntitlement({ now: T0, config: cfgRow(), beta: { access_status: 'approved' }, subscriptions: [], trial: null, ledgerSeconds: 0 }).access, 'beta');
  const t = resolveEntitlement({ now: T0, config: cfgRow(), beta: null, subscriptions: [], trial: null, ledgerSeconds: 0 });
  assert.equal(t.access, 'trial'); assert.equal(t.trial.limitSeconds, 900);
});
test('wording: the required policy text and heading are present and identical on the terms page and in the app', () => {
  const POLICY = 'Your subscription provides premium access for one month from successful activation. Auto-renewal is optional and requires your explicit consent. If you disable auto-renewal, your existing access continues until the current subscription expires. You can manually purchase another month at any time. Subscription payments are non-refundable except where a refund or reversal is required by applicable law, payment-provider rules or app-store policies.';
  assert.ok(read('../../../critical-care-universe/auth/access.js').includes(POLICY));
  assert.ok(read('../../../critical-care-universe/legal/subscription.html').replace(/\s+/g, ' ').includes(POLICY));
  assert.match(read('../../../critical-care-universe/legal/subscription.html'), /CCU Monthly Subscription/);
});
