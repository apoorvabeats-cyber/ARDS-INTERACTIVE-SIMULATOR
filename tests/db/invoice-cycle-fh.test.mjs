// F-H: a payment settled late whose event carries no billing cycle used to be stamped with the subscription's CURRENT cycle. payflow.mjs now reads the payment's own invoice first (invoiceCycle).
// LOCAL ONLY: the fake provider models the DOCUMENTED Razorpay fields (payment.invoice_id, invoice billing_start/billing_end/payment_id/subscription_id). Real Razorpay behaviour is UNVERIFIED:
// F-H stays open until real test-mode payloads confirm those fields (see supabase/sql/STAGING-HARDENING-ORDER.md).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook, expiryOf, periods, addMonth } from './support.mjs';
import { CONSENT_VERSION, TERMS_VERSION } from '../../supabase/functions/_shared/policy.mjs';
after(stopServer);
const AR = { auto_renew_consent: true, consent_version: CONSENT_VERSION, terms_version: TERMS_VERSION };
const clone = (x) => structuredClone(x);
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString().slice(0, 16));
const co = (w, u, mode, body = {}) => w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode, body });
const perms = (a) => a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
/** n past cycles, charged (all before any delivery = an outage), then delivered as payment.captured WITH subscription_id (no cycle in the event) in the given order. */
async function late(n, order, opt = {}) {
  const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'active';
  const d = new Date(); let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, d.getUTCDate(), 10); const pays = {}; let end;
  for (let k = 1; k <= n; k++) { end = addMonth(t); pays[k] = fp.state.charge(A, { start: t, end, ...(opt.charge || {}) }); t = end; }
  if (opt.tamper) opt.tamper(fp, pays, A);
  const outs = []; for (const k of order) outs.push((await w.webhook(hook.paymentCaptured(clone(pays[k])), 'late' + k)).outcomes.join());
  const exp = await expiryOf(db, u), per = await db.q(`select provider_start, provider_end from payment_periods where user_id=$1 order by created_at`, [u]);
  const aud = await db.q(`select action from access_audit_log where action like 'provider_period%'`);
  await db.close(); return { exp, fair: Math.floor(end / 1000) * 1000, per, outs, aud: aud.map((a) => a.action), calls: fp.state.calls.length };
}
test('FH-1. a renewal delivered late (after later cycles were charged) gets ITS OWN cycle: fair end in both delivery orders', async () => {
  for (const order of [[1, 2], [2, 1]]) { const r = await late(2, order); assert.equal(r.exp, r.fair, `order ${order}: ${iso(r.exp)} vs fair ${iso(r.fair)}`); }
});
test('FH-2. three late cycles, all six delivery orders: with F-G in the default database every order ends at the fair date', async () => {
  for (const o of perms([1, 2, 3])) { const r = await late(3, o); assert.equal(r.exp, r.fair, `order ${o}: ${iso(r.exp)} vs ${iso(r.fair)}`); }
});
test('FH-3. unchanged when it should be: a payment delivered on time (event carries the cycle, or the cycle IS the current one) ends exactly as before', async () => {
  const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'active';
  const d = new Date(); const t0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, d.getUTCDate(), 10), t1 = addMonth(t0), t2 = addMonth(t1);
  const p1 = fp.state.charge(A, { start: t0, end: t1 }); await w.webhook(hook.paymentCaptured(clone(p1)), 'on1'); const p2 = fp.state.charge(A, { start: t1, end: t2 }); await w.webhook(hook.paymentCaptured(clone(p2)), 'on2');
  assert.equal(await expiryOf(db, u), Math.floor(t2 / 1000) * 1000); await db.close();
});
test('FH-4. the invoice cannot be trusted -> exactly the previous behaviour, no error: no invoice, an invoice of another payment, an invoice of another subscription, a failed read', async () => {
  const base = await late(2, [1, 2], { charge: { noInvoice: true } });                                       // no invoice at all = what the original code does
  const cases = {
    otherPayment: (fp, pays) => { fp.state.invoices[pays[1].invoice_id].payment_id = 'pay_someone_else'; fp.state.invoices[pays[2].invoice_id].payment_id = 'pay_someone_else'; },
    otherSubscription: (fp, pays) => { for (const k of [1, 2]) fp.state.invoices[pays[k].invoice_id].subscription_id = 'sub_other'; },
    missing: (fp, pays) => { for (const k of [1, 2]) delete fp.state.invoices[pays[k].invoice_id]; },
  };
  for (const [name, tamper] of Object.entries(cases)) { const r = await late(2, [1, 2], { tamper }); assert.equal(r.exp, base.exp, name + ': same as the original behaviour'); assert.deepEqual(r.outs, base.outs, name); }
});
test('FH-5. an implausible invoice period (45 days) is ignored: the result is exactly the previous behaviour, no crash', async () => {
  const base = await late(1, [1], { charge: { noInvoice: true } });
  const r = await late(1, [1], { tamper: (fp, pays) => { fp.state.invoices[pays[1].invoice_id].billing_end = fp.state.invoices[pays[1].invoice_id].billing_start + 45 * 86400; } });
  assert.equal(r.exp, base.exp); assert.deepEqual(r.outs, base.outs);
});
test('FH-6. when the event already carries the cycle (subscription.charged) the invoice is NOT read: no extra provider call, same result', async () => {
  const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'active';
  const d = new Date(); const t0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, d.getUTCDate(), 10), t1 = addMonth(t0);
  const p = fp.state.charge(A, { start: t0, end: t1 }); await w.webhook(hook.subscriptionCharged(clone(fp.state.subs[A]), clone(p)), 'sc1');
  assert.equal(fp.state.calls.filter((c) => c[0] === 'GET' && String(c[1]).startsWith('/invoices')).length, 0, 'no invoice read');
  assert.equal(await expiryOf(db, u), Math.floor(t1 / 1000) * 1000); await db.close();
});
