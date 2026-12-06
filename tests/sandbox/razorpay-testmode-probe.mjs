// Razorpay TEST-MODE probe: records the real response shapes our mandate code depends on. Refuses to run with a live key. Needs RAZORPAY_KEY_ID (rzp_test_...), RAZORPAY_KEY_SECRET.
//   node tests/sandbox/razorpay-testmode-probe.mjs                       read-only: unknown ids, plan fetch
//   RAZORPAY_PLAN_ID=plan_xxx node tests/sandbox/razorpay-testmode-probe.mjs --create   also creates ONE test-mode subscription (no charge is possible without a checkout), reads it, cancels it, cancels it again
// Test mode moves no money. Nothing here touches a live account, the database or any deployed function. Output goes to tests/sandbox/out/razorpay-probe.json (git-ignored); credentials are never printed or written.
import { mkdirSync, writeFileSync } from 'node:fs';
import { providerNotFound } from '../../supabase/functions/_shared/payflow.mjs';
const id = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
if (!id || !secret) { console.log('SKIPPED  set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (test mode)'); process.exit(2); }
if (!/^rzp_test_/.test(id)) { console.log('REFUSED  this probe only runs with a test-mode key (rzp_test_...)'); process.exit(3); }
const call = async (method, path, body) => { const r = await fetch('https://api.razorpay.com/v1' + path, { method, headers: { Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); let data = null; try { data = await r.json(); } catch {} return { ok: r.ok, status: r.status, data }; };
const report = []; let failed = 0;
const check = (ok, what, detail) => { if (!ok) failed++; console.log((ok ? 'PASS  ' : 'FAIL  ') + what + (detail ? '  ' + detail : '')); };
const rec = (name, r) => { report.push({ name, status: r.status, ok: r.ok, body: r.data }); return r; };
const SUB_KEYS = ['id', 'entity', 'plan_id', 'status', 'current_start', 'current_end', 'paid_count', 'total_count', 'notes'];

let r = rec('GET unknown subscription', await call('GET', '/subscriptions/sub_DoesNotExist0001'));
check(providerNotFound(r), 'an unknown subscription id is recognised as "not found" by providerNotFound()', `HTTP ${r.status} ${r.data?.error?.code} "${r.data?.error?.description}"`);
r = rec('GET unknown payment', await call('GET', '/payments/pay_DoesNotExist0001'));
check(providerNotFound(r), 'an unknown payment id is recognised as "not found"', `HTTP ${r.status} "${r.data?.error?.description}"`);
r = rec('POST cancel unknown subscription', await call('POST', '/subscriptions/sub_DoesNotExist0001/cancel', { cancel_at_cycle_end: 1 }));
check(!r.ok && providerNotFound(r) || (!r.ok && r.status === 400), 'cancelling an unknown id fails with a 4xx (our code then reads the id back and reports not-found)', `HTTP ${r.status} "${r.data?.error?.description}"`);

if (process.argv.includes('--create')) {
  const plan = process.env.RAZORPAY_PLAN_ID; if (!plan) { console.log('SKIPPED  --create needs RAZORPAY_PLAN_ID (a TEST-mode plan)'); }
  else {
    const c = rec('POST create subscription', await call('POST', '/subscriptions', { plan_id: plan, total_count: 120, quantity: 1, customer_notify: 1, notes: { probe: 'ccu-sandbox-probe' } }));
    check(c.ok && c.data?.status === 'created' && SUB_KEYS.every((k) => k in c.data), 'create: status "created" and the fields our code reads are present', 'missing: ' + SUB_KEYS.filter((k) => !(k in (c.data ?? {}))).join(',') || 'none');
    if (c.ok) {
      const ref = c.data.id;
      r = rec('GET created subscription', await call('GET', '/subscriptions/' + ref)); check(r.ok && r.data.status === 'created' && r.data.current_start === null && r.data.current_end === null, 'a subscription nobody has paid for has status "created" and null current_start/current_end', JSON.stringify({ s: r.data?.status, cs: r.data?.current_start, ce: r.data?.current_end }));
      r = rec('POST cancel at cycle end (no billing cycle yet)', await call('POST', `/subscriptions/${ref}/cancel`, { cancel_at_cycle_end: 1 })); check(!r.ok && r.status === 400, 'cycle-end cancel of a never-paid subscription is HTTP 400 (our code then cancels immediately)', `HTTP ${r.status} "${r.data?.error?.description}"`);
      r = rec('POST cancel immediately', await call('POST', `/subscriptions/${ref}/cancel`, { cancel_at_cycle_end: 0 })); check(r.ok && r.data?.status === 'cancelled', 'immediate cancel returns the subscription with status "cancelled"', `HTTP ${r.status} status=${r.data?.status}`);
      r = rec('POST cancel again', await call('POST', `/subscriptions/${ref}/cancel`, { cancel_at_cycle_end: 1 })); check(!r.ok && r.status === 400, 'cancelling an already-cancelled subscription is HTTP 400; our code reads it back and confirms "cancelled"', `HTTP ${r.status} "${r.data?.error?.description}"`);
      r = rec('GET cancelled subscription', await call('GET', '/subscriptions/' + ref)); check(r.ok && r.data.status === 'cancelled', 'the read-back says "cancelled"');
    }
  }
}
mkdirSync(new URL('./out/', import.meta.url), { recursive: true }); writeFileSync(new URL('./out/razorpay-probe.json', import.meta.url), JSON.stringify(report, null, 2));
console.log(failed ? `\n${failed} check(s) FAILED - see tests/sandbox/out/razorpay-probe.json` : '\nall checks passed - responses saved to tests/sandbox/out/razorpay-probe.json');
process.exit(failed ? 1 : 0);
