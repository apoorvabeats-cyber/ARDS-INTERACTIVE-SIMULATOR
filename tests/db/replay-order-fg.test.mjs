// F-G (staging_10): ordering the replay by the provider's own cycle start corrects the reverse-order over-grant ONLY when every valid payment has a complete, plausible provider cycle (FG-1, FG-2).
// It is a partial correction: a delayed payment.captured without reliable cycle information is still misattributed (FG-3, FG-4 demonstrate this residual limitation; F-H is open). Runs on the default (hardened) database.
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

/** n past monthly cycles (the last ends about now), settled in the given order through the real webhook code. mode: 'charged' = subscription.charged (carries the cycle), 'captured' = payment.captured only (no cycle). */
async function cycles(n, order, mode = 'charged') {
  const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'active';
  const d = new Date(); let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, d.getUTCDate(), 10);
  const ev = {}; const ends = [];
  for (let k = 1; k <= n; k++) { const e = addMonth(t); const p = fp.state.charge(A, { start: t, end: e }); ev[k] = mode === 'charged' ? hook.subscriptionCharged(clone(fp.state.subs[A]), clone(p)) : hook.paymentCaptured(clone(p)); ends.push(e); t = e; }
  for (const k of order) await w.webhook(ev[k], 'c' + k);
  const exp = await expiryOf(db, u), per = await periods(db, u); await db.close();
  return { exp, fair: Math.floor(ends[n - 1] / 1000) * 1000, n: per.length };
}

test('FG-1. two cycles in either order end at the same date', async () => {
  const a = await cycles(2, [1, 2]), b = await cycles(2, [2, 1]);
  assert.equal(a.exp, a.fair); assert.equal(b.exp, a.exp, `in order ${iso(a.exp)}; reversed ${iso(b.exp)}`);
});
test('FG-2. three cycles: all 6 settlement orders end at the same date, each paying exactly 3 periods', async () => {
  const base = await cycles(3, [1, 2, 3]); assert.equal(base.exp, base.fair);
  for (const o of perms([1, 2, 3])) { const r = await cycles(3, o); assert.equal(r.n, 3); assert.equal(r.exp, base.exp, `order ${o.join('>')}: ${iso(r.exp)} vs ${iso(base.exp)}`); }
});
test('FG-3. LIMIT of option A: two cycles known only from payment.captured (no provider cycle attached) still depend on settlement order', async () => {
  const a = await cycles(2, [1, 2], 'captured'), b = await cycles(2, [2, 1], 'captured');
  console.log(`# FG-3 payment.captured only: in order ${iso(a.exp)}, reversed ${iso(b.exp)}, fair ${iso(a.fair)}`);
  assert.equal(a.n, 2); assert.equal(b.n, 2);   // documents the outcome, does not assert equality: this is the residual gap
});

test('FG-4. diagnosis of FG-3: a late payment.captured (no cycle in the event) makes the server read the subscription NOW, which describes the NEWEST cycle, so older payments are stamped with the wrong cycle', async () => {
  const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'active';
  const d = new Date(); const t0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 2, d.getUTCDate(), 10), t1 = addMonth(t0), t2 = addMonth(t1);
  const p1 = fp.state.charge(A, { start: t0, end: t1 }), p2 = fp.state.charge(A, { start: t1, end: t2 });          // both charged; nothing delivered yet (outage)
  await w.webhook(hook.paymentCaptured(clone(p1)), 'late1'); await w.webhook(hook.paymentCaptured(clone(p2)), 'late2');
  const per = await db.q(`select payment_id, provider_start, provider_end from payment_periods where user_id=$1 order by created_at`, [u]);
  console.log('# FG-4 late captured-only periods:', JSON.stringify(per.map((p) => [p.payment_id === p1.id ? 'older' : 'newer', iso(p.provider_start && +p.provider_start), iso(p.provider_end && +p.provider_end)])), 'older cycle really was', iso(t0), '->', iso(t1));
  const late = await expiryOf(db, u); await db.close();
  // the same two payments delivered on time (each before the next charge)
  const db2 = await freshDb(), fp2 = fakeRazorpay(), w2 = wire(db2, fp2), u2 = await db2.user();
  const B = (await co(w2, u2, 'auto_renew', AR)).body.subscription_id; fp2.state.subs[B].status = 'active';
  const q1 = fp2.state.charge(B, { start: t0, end: t1 }); await w2.webhook(hook.paymentCaptured(clone(q1)), 'on1');
  const q2 = fp2.state.charge(B, { start: t1, end: t2 }); await w2.webhook(hook.paymentCaptured(clone(q2)), 'on2');
  const onTime = await expiryOf(db2, u2); await db2.close();
  console.log('# FG-4 on time:', iso(onTime), ' late (both after an outage):', iso(late), ' fair:', iso(t2));
  assert.equal(onTime, Math.floor(t2 / 1000) * 1000, 'on time is exact');
});
