// F6 / F7 / F8: every outbound provider call has a deadline and a typed result; a timeout, an outage, a refused credential or a rate limit is never success and never "not found";
// Razorpay's immediate-cancel fallback fires only for its one documented refusal; Apple API errors are classified. Real functions, fake providers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, hook } from './support.mjs';
import { classifyStatus, providerFetch, kindOf, isRetryableKind, PROVIDER_TIMEOUT_MS } from '../../supabase/functions/_shared/providererr.mjs';
import { scrubLog } from '../../supabase/functions/_shared/logsafe.mjs';
import { makeAppleApi, appleProviderError } from '../../supabase/functions/_shared/appleapi.mjs';
import { AppleVerifyError } from '../../supabase/functions/_shared/appleerror.mjs';
import * as storeflow from '../../supabase/functions/_shared/storeflow.mjs';
import { CONSENT_VERSION, TERMS_VERSION } from '../../supabase/functions/_shared/policy.mjs';
after(stopServer);

const reply = (status, body, headers = {}) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
/** A fetch that honours AbortSignal, like the real one, and never answers on its own. */
const hanging = () => (url, init) => new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: init.signal.reason?.name || 'AbortError' }))); });

test('P1. status classification: not found / auth / rate limit / unavailable / rejected are different things', () => {
  const k = (s) => classifyStatus(s);
  assert.equal(k(200), 'ok'); assert.equal(k(204), 'ok');
  assert.equal(k(404), 'not_found'); assert.equal(k(410), 'not_found');
  assert.equal(k(401), 'auth_failed'); assert.equal(k(403), 'auth_failed');
  assert.equal(k(429), 'rate_limited');
  for (const s of [408, 500, 502, 503, 504, 0]) assert.equal(k(s), 'unavailable', String(s));
  assert.equal(k(400), 'rejected'); assert.equal(k(409), 'rejected'); assert.equal(k(422), 'rejected');
  for (const kind of ['unavailable', 'timeout', 'rate_limited']) assert.ok(isRetryableKind(kind), kind);
  for (const kind of ['ok', 'not_found', 'auth_failed', 'rejected', 'malformed', 'not_configured']) assert.ok(!isRetryableKind(kind), kind);
  assert.equal(kindOf({ ok: false, status: 503 }), 'unavailable'); assert.equal(kindOf({ ok: false, status: 404 }), 'not_found'); assert.equal(kindOf({ kind: 'timeout', status: 0 }), 'timeout');
});

test('P2. providerFetch: a deadline ends a hanging call as a retryable timeout (never ok), network errors are "unavailable", bodies and credentials are not echoed', async () => {
  const t0 = Date.now();
  const to = await providerFetch(hanging(), 'https://x.test/a', { headers: { Authorization: 'Bearer SECRET-TOKEN' }, body: '{"card":"4111"}' }, { timeoutMs: 40 });
  assert.ok(Date.now() - t0 < 2000, 'it really gave up');
  assert.deepEqual([to.ok, to.status, to.kind, to.retryable, to.data], [false, 0, 'timeout', true, null]);
  assert.ok(!JSON.stringify(to).includes('SECRET-TOKEN') && !JSON.stringify(to).includes('4111'));
  const net = await providerFetch(async () => { throw new TypeError('connection refused'); }, 'https://x.test', {}, { timeoutMs: 100 });
  assert.deepEqual([net.ok, net.kind, net.retryable], [false, 'unavailable', true]);
  const ok = await providerFetch(reply(200, { a: 1 }), 'https://x.test', {}, { timeoutMs: 100 }); assert.deepEqual([ok.ok, ok.kind, ok.data], [true, 'ok', { a: 1 }]);
  for (const [st, kind, retry] of [[404, 'not_found', false], [401, 'auth_failed', false], [403, 'auth_failed', false], [429, 'rate_limited', true], [500, 'unavailable', true], [503, 'unavailable', true], [400, 'rejected', false]]) {
    const r = await providerFetch(reply(st, { error: 'x' }), 'https://x.test', {}, { timeoutMs: 100 });
    assert.deepEqual([r.ok, r.kind, r.retryable], [false, kind, retry], String(st));
  }
  const bad = await providerFetch(reply(200, '<html>not json</html>'), 'https://x.test', {}, { timeoutMs: 100 });
  assert.deepEqual([bad.ok, bad.kind], [false, 'malformed'], 'a 200 that is not JSON is not a success');
  const noJson = await providerFetch(reply(200, ''), 'https://x.test', {}, { timeoutMs: 100, json: false }); assert.equal(noJson.ok, true, 'a call that has no body to read (acknowledge) is fine');
  for (const [name, ms] of Object.entries(PROVIDER_TIMEOUT_MS)) assert.ok(ms >= 5000 && ms <= 30000, name + ' has a sane deadline');
});

// ---------------------------------------------------------------- Apple
const fakeVerifier = { transaction: async () => ({ tx: { originalTransactionId: '1', transactionId: '1' }, env: 'Production' }), renewal: async () => ({ renewal: {} }) };
const appleWith = (get) => makeAppleApi({ get, verifier: fakeVerifier });
const rej = async (p, code, retryable) => { await assert.rejects(p, (e) => e instanceof AppleVerifyError && e.code === code && !!e.retryable === retryable, code); };

test('F8. Apple API errors: only 404 is "not found"; auth, rate limit, outage, timeout, malformed answers and missing credentials are all different errors and never "not found"', async () => {
  assert.equal(await appleWith(async () => ({ ok: false, status: 404, data: null, kind: 'not_found' })).transaction('1'), null, '404 -> Apple does not have it');
  assert.equal(await appleWith(async () => ({ ok: false, status: 404, data: { errorCode: 4040010 } })).current('1'), null, 'fakes without a kind are classified by status');
  await rej(appleWith(async () => ({ ok: false, status: 401, data: null, kind: 'auth_failed' })).transaction('1'), 'provider_auth_failed', false);
  await rej(appleWith(async () => ({ ok: false, status: 403, data: null })).transaction('1'), 'provider_auth_failed', false);
  await rej(appleWith(async () => ({ ok: false, status: 429, data: null, kind: 'rate_limited' })).transaction('1'), 'rate_limited', true);
  await rej(appleWith(async () => ({ ok: false, status: 500, data: null })).transaction('1'), 'provider_unavailable', true);
  await rej(appleWith(async () => ({ ok: false, status: 503, data: null })).current('1'), 'provider_unavailable', true);
  await rej(appleWith(async () => ({ ok: false, status: 0, data: null, kind: 'timeout' })).transaction('1'), 'provider_unavailable', true);
  await rej(appleWith(async () => ({ ok: false, status: 400, data: { errorCode: 4000006 } })).transaction('1'), 'provider_rejected', false);
  await rej(appleWith(async () => ({ ok: false, status: 503, data: null, kind: 'not_configured' })).transaction('1'), 'not_configured:credentials', false);
  await rej(appleWith(async () => ({ ok: true, status: 200, data: null })).transaction('1'), 'malformed_response', false);
  await rej(appleWith(async () => ({ ok: true, status: 200, data: {} })).transaction('1'), 'malformed_response', false);
  assert.equal(appleProviderError({ ok: true, status: 200, kind: 'ok' }), null);
});

test('F8b. an Apple or Google outage is answered as "try again" and grants nothing; "not found" stays 404; our own refused credentials are an operator problem, not "purchase not found"', async () => {
  const thrower = (e) => ({ apple: { current: async () => { throw e; } }, audit: async () => {} });
  const outage = await storeflow.verifyApplePurchase(thrower(new AppleVerifyError('provider_unavailable', { retryable: true })), { userId: 'u', transactionId: '1' });
  assert.deepEqual([outage.status, outage.body.error], [503, 'store_unavailable']);
  const limited = await storeflow.verifyApplePurchase(thrower(new AppleVerifyError('rate_limited', { retryable: true })), { userId: 'u', transactionId: '1' });
  assert.deepEqual([limited.status, limited.body.error], [503, 'store_unavailable']);
  const auth = await storeflow.verifyApplePurchase(thrower(new AppleVerifyError('provider_auth_failed')), { userId: 'u', transactionId: '1' });
  assert.equal(auth.status, 502); assert.notEqual(auth.body.error, 'transaction_not_found');
  const nf = await storeflow.verifyApplePurchase({ apple: { current: async () => null }, audit: async () => {} }, { userId: 'u', transactionId: '1' });
  assert.deepEqual([nf.status, nf.body.error], [404, 'transaction_not_found']);
  const g = (r) => storeflow.verifyGooglePurchase({ google: { subscription: async () => r } }, { userId: 'u', token: 't' });
  const cases = [
    [{ ok: false, status: 0, data: null, kind: 'timeout' }, 503, 'store_unavailable'], [{ ok: false, status: 503, data: null, kind: 'unavailable' }, 503, 'store_unavailable'], [{ ok: false, status: 429, data: null, kind: 'rate_limited' }, 503, 'store_unavailable'],
    [{ ok: false, status: 401, data: null, kind: 'auth_failed' }, 503, 'store_auth_failed'], [{ ok: false, status: 503, data: null, kind: 'not_configured' }, 503, 'store_not_configured'],
    [{ ok: false, status: 404, data: null, kind: 'not_found' }, 404, 'purchase_not_found'], [{ ok: false, status: 200, data: null, kind: 'malformed' }, 502, 'store_response_invalid'],
  ];
  for (const [r, st, err] of cases) { const out = await g(r); assert.deepEqual([out.status, out.body.error], [st, err], r.kind); }
});

// ---------------------------------------------------------------- Razorpay
const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const AR = { auto_renew_consent: true, consent_version: CONSENT_VERSION, terms_version: TERMS_VERSION };
const co = (w, u, mode, body = {}) => w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode, body });
const mandates = (db, u) => db.q(`select provider_ref, status, last_error from payment_mandates where user_id=$1 order by created_at`, [u]);
const cancels = (fp) => fp.state.calls.filter((c) => c[0] === 'POST' && /\/cancel$/.test(c[1])).map((c) => c[2].cancel_at_cycle_end);
async function activate(fp, w, subId) {
  const sub = fp.state.subs[subId]; sub.status = 'authenticated'; await w.webhook(hook.subscription('authenticated', sub));
  const pay = fp.state.charge(subId); await w.webhook(hook.subscriptionCharged(fp.state.subs[subId], pay)); await w.webhook(hook.subscription('activated', fp.state.subs[subId]));
}
/** Replace what the provider answers to a cancel POST, once, with a scripted answer; everything else is the normal fake. */
function scriptCancel(fp, answer) { const real = fp.provider.post; let used = false; fp.provider.post = async (path, body) => { if (!used && /\/cancel$/.test(path) && body.cancel_at_cycle_end === 1) { used = true; fp.state.calls.push(['POST', path, body]); return answer; } return real(path, body); }; }

test('F7a. the immediate-cancel fallback fires only for the documented "no billing cycle" refusal on a subscription that was never charged', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id;
  fp.state.subs[A].status = 'authenticated'; await w.webhook(hook.subscription('authenticated', fp.state.subs[A]));
  const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });
  assert.equal(r.status, 200); assert.deepEqual(cancels(fp), [1, 0], 'at cycle end first, then immediately'); assert.equal(fp.state.subs[A].status, 'cancelled');
  assert.equal((await mandates(db, u))[0].status, 'cancelled');
  await db.close();
});

test('F7b. any OTHER 400 does not trigger an immediate cancel: the mandate stays open, an administrator is told, nothing is cancelled', async () => {
  for (const description of ['Something unexpected about this subscription', 'The api key provided is invalid', 'Subscription is not cancellable in halted status.', 'Subscription cannot be cancelled since no billing cycle is going on and more words']) {
    const { db, fp, w, u } = await setup();
    const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
    scriptCancel(fp, { ok: false, status: 400, data: { error: { code: 'BAD_REQUEST_ERROR', description } } });
    const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });
    assert.deepEqual([r.status, r.body.error], [409, 'cancel_needs_review'], description);
    assert.deepEqual(cancels(fp), [1], 'no immediate cancel was attempted: ' + description);
    assert.equal(fp.state.subs[A].status, 'active', 'the provider subscription was not touched');
    assert.notEqual((await mandates(db, u))[0].status, 'cancelled', 'never marked cancelled without the provider confirming');
    assert.ok(w.alerts.some((a) => /needs review/i.test(a.subject)), 'an administrator is alerted');
    await db.close();
  }
});

test('F7b2. an unrecognised 400 on a subscription that was NEVER charged is still not turned into an immediate cancel (only the documented refusal is)', async () => {
  for (const description of ['Something unexpected about this subscription', 'The requested URL was not found on the server', 'Subscription cannot be cancelled since no billing cycle is going on and more words', '']) {
    const { db, fp, w, u } = await setup();
    const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id;
    fp.state.subs[A].status = 'authenticated'; await w.webhook(hook.subscription('authenticated', fp.state.subs[A]));
    scriptCancel(fp, { ok: false, status: 400, data: { error: { code: 'BAD_REQUEST_ERROR', description } } });
    const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });
    assert.deepEqual([r.status, r.body.error], [409, 'cancel_needs_review'], JSON.stringify(description));
    assert.deepEqual(cancels(fp), [1], 'no immediate cancel for: ' + JSON.stringify(description)); assert.equal(fp.state.subs[A].status, 'authenticated');
    await db.close();
  }
});

test('F7c. the "no billing cycle" refusal for a subscription the provider says is ACTIVE is contradictory: not cancelled immediately (that would cancel something that was paid for)', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
  scriptCancel(fp, { ok: false, status: 400, data: { error: { code: 'BAD_REQUEST_ERROR', description: 'Subscription cannot be cancelled since no billing cycle is going on' } } });
  const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });
  assert.deepEqual([r.status, r.body.error], [409, 'cancel_needs_review']); assert.deepEqual(cancels(fp), [1]); assert.equal(fp.state.subs[A].status, 'active');
  await db.close();
});

test('F7d. timeout, outage, rate limit and refused credentials on a cancel are retryable/operator errors: never cancelled locally, never an immediate cancel, and a retry then works', async () => {
  for (const [name, answer, retryable] of [['timeout', { ok: false, status: 0, data: null, kind: 'timeout', retryable: true }, true], ['503', { ok: false, status: 503, data: null }, true], ['429', { ok: false, status: 429, data: null, kind: 'rate_limited', retryable: true }, true], ['401', { ok: false, status: 401, data: { error: { description: 'Authentication failed' } } }, false]]) {
    const { db, fp, w, u } = await setup();
    const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
    scriptCancel(fp, answer);
    const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });
    assert.equal(r.status, 502, name); assert.equal(!!r.body.retryable, retryable, name);
    assert.deepEqual(cancels(fp), [1], name + ': no fallback'); assert.equal(fp.state.subs[A].status, 'active');
    assert.notEqual((await mandates(db, u))[0].status, 'cancelled');
    const again = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' });                                          // the scripted failure was one-shot: the retry reaches the provider and succeeds
    assert.equal(again.status, 200, name + ' retry'); assert.ok(['cancel_requested', 'cancelled'].includes((await mandates(db, u))[0].status), 'after the retry the provider has confirmed the cancel (at cycle end: the paid month stays)');
    await db.close();
  }
});

test('F7e. cleanup of unpaid mandates uses the same sequence: an unrecognised refusal is flagged for review, never forced', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; fp.state.subs[A].status = 'authenticated';
  const real = fp.provider.post; fp.provider.post = async (p, b) => /\/cancel$/.test(p) ? { ok: false, status: 400, data: { error: { description: 'Unknown reason' } } } : real(p, b);
  const out = await w.flow.cancelAtProvider(w.deps, A, true);
  assert.deepEqual([out.ok, out.review], [false, true]); assert.equal(fp.state.subs[A].status, 'authenticated');
  await db.close();
});

test('F6. creating a checkout when the gateway times out or is down releases the slot, charges nothing, grants nothing, and says "try again"', async () => {
  for (const [name, answer, status, error, retryable] of [['timeout', { ok: false, status: 0, data: null, kind: 'timeout', retryable: true }, 502, 'gateway_error', true], ['not configured', { ok: false, status: 503, data: { error: 'gateway_not_configured' }, kind: 'not_configured' }, 503, 'gateway_not_configured', false], ['auth', { ok: false, status: 401, data: null }, 503, 'gateway_not_configured', false]]) {
    const { db, fp, w, u } = await setup();
    const real = fp.provider.post; let n = 0; fp.provider.post = async (p, b) => (p === '/orders' && n++ === 0) ? answer : real(p, b);
    const r = await co(w, u, 'one_time');
    assert.deepEqual([r.status, r.body.error, !!r.body.retryable], [status, error, retryable], name);
    assert.equal((await db.q(`select count(*)::int n from payment_transactions where user_id=$1 and payment_status='created'`, [u]))[0].n, 0, name + ': no stranded checkout');
    assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1 and expiry_date > now()`, [u]))[0].n, 0, name + ': no access granted');
    assert.equal((await co(w, u, 'one_time')).status, 200, name + ': the next try works');
    await db.close();
  }
});

test('F6b. a Razorpay READ that times out raises gateway_read_failed (the sender retries / the caller sees 502): never "payment not found", never "paid", nothing applied', async () => {
  const { db, fp, w, u } = await setup();
  fp.provider.get = async () => ({ ok: false, status: 0, data: null, kind: 'timeout', retryable: true });
  await assert.rejects(w.flow.settleRazorpayPayment(w.deps, { userId: u, paymentId: 'pay_x', orderId: 'order_x', via: 'verify' }), (e) => /^gateway_read_failed:payment:timeout$/.test(e.message));
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where user_id=$1`, [u]))[0].n, 0);
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1`, [u]))[0].n, 0, 'no access');
  await db.close();
});

test('F12. text written to a log has bearer tokens, purchase tokens in URLs, token/signature query values and long opaque strings removed, and is cut short', () => {
  const tok = 'ya29.' + 'A'.repeat(60), purchase = 'kcobpngjdmeallbbghonoeoc.AO-J1Oz' + 'x'.repeat(30);
  const dirty = `error sending request for url (https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.ccu.app/purchases/subscriptionsv2/tokens/${purchase}) Authorization: Bearer ${tok} https://oauth2.googleapis.com/tokeninfo?id_token=eyJabc.def.ghi&x=1 signature=deadbeef`;
  const clean = scrubLog(dirty);
  for (const secret of [tok, purchase, 'eyJabc.def.ghi', 'deadbeef']) assert.ok(!clean.includes(secret), secret.slice(0, 10));
  assert.ok(clean.includes('com.ccu.app') && /redacted/.test(clean), 'the useful part stays: ' + clean);
  assert.equal(scrubLog('gateway_read_failed:payment:timeout'), 'gateway_read_failed:payment:timeout', 'our own short error codes are untouched');
  assert.ok(scrubLog('x'.repeat(5) + ' '.repeat(1) + 'y '.repeat(400)).length <= 300);
  assert.equal(scrubLog(undefined), '');
});

// ---------------------------------------------------------------- Phase 3: retry safety
const MARK = 'LEAK-MARKER-rzp_live_SECRETDESCRIPTION-9f3a';
const seen = (x) => JSON.stringify(x ?? null).includes(MARK);

test('R1. retrying a payment verification after a provider timeout applies the payment once; two concurrent verifications of one payment also apply it once', async () => {
  const { db, fp, w, u } = await setup();
  const co1 = await co(w, u, 'one_time'); const pay = fp.state.capture({ order_id: co1.body.order_id, amount: 58000, notes: { user_id: u } });
  const settle = () => w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: co1.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' });
  const real = fp.provider.get; fp.provider.get = async (p) => (p.startsWith('/payments/') && !p.endsWith('/refunds')) ? { ok: false, status: 0, data: null, kind: 'timeout', retryable: true } : real(p);
  await assert.rejects(settle(), /^Error: gateway_read_failed:payment:timeout$/);
  assert.equal((await db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]))[0].n, 0, 'a timed-out verification grants nothing');
  fp.provider.get = real;
  const rs = await Promise.all([settle(), settle(), settle()]);
  assert.equal((await db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]))[0].n, 1, 'exactly one period: ' + JSON.stringify(rs.map((r) => r.status)));
  await settle(); assert.equal((await db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]))[0].n, 1, 'a later retry changes nothing');
  await db.close();
});

test('R2. a payment whose amount does not match, or that the provider has not captured, never grants access however many times it is retried', async () => {
  const { db, fp, w, u } = await setup();
  const c = await co(w, u, 'one_time'); const bad = fp.state.capture({ order_id: c.body.order_id, amount: 100, notes: { user_id: u } });
  for (let i = 0; i < 3; i++) await w.flow.settleRazorpayPayment(w.deps, { paymentId: bad.id, ref: c.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' }).catch(() => {});
  fp.state.payments[bad.id].status = 'authorized'; for (let i = 0; i < 2; i++) await w.flow.settleRazorpayPayment(w.deps, { paymentId: bad.id, ref: c.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' }).catch(() => {});
  assert.equal((await db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]))[0].n, 0);
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1 and expiry_date > now()`, [u]))[0].n, 0);
  await db.close();
});

test('R3. cancel: a failed attempt is never recorded as a success; the retry that succeeds leaves one consistent mandate state; repeating it again changes nothing', async () => {
  const { db, fp, w, u } = await setup();
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
  const state = async () => (await db.q(`select status, cancelled_at is not null as done from payment_mandates where user_id=$1`, [u]))[0];
  fp.state.cancelFailures = 3;                                                                                 // the provider fails (502) on the first three cancel calls
  const first = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' }); assert.equal(first.status, 502);
  assert.notEqual((await state()).status, 'cancelled'); assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, true, 'auto-renew still on: nothing was recorded');
  let tries = 1, ok = first; while (ok.status !== 200 && tries < 6) { assert.equal(ok.status, 502); assert.notEqual((await state()).status, 'cancelled', 'attempt ' + tries + ' failed and is not recorded as a success'); ok = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' }); tries++; }
  assert.equal(ok.status, 200); assert.equal(tries, 4, 'it took exactly the three failures plus one success');
  const s1 = await state(); assert.ok(['cancel_requested', 'cancelled'].includes(s1.status), s1.status);
  const again = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' }); assert.ok([200, 409].includes(again.status), String(again.status));
  assert.deepEqual(await state(), s1, 'repeating a successful cancel changes nothing');
  assert.equal((await db.q(`select count(*)::int n from payment_mandates where user_id=$1`, [u]))[0].n, 1, 'still one mandate');
  await db.close();
});

test('R4. retryable and failed provider answers never put the provider\'s own text, credentials or ids into what the caller receives', async () => {
  const { db, fp, w, u } = await setup();
  const leaky = (status, kind) => ({ ok: false, status, data: { error: { code: 'BAD_REQUEST_ERROR', description: MARK, field: 'key_id', metadata: { key: 'rzp_live_SECRET' } } }, ...(kind ? { kind } : {}) });
  const realPost = fp.provider.post, realGet = fp.provider.get;
  // checkout creation fails
  fp.provider.post = async (p, b) => p === '/orders' ? leaky(500) : realPost(p, b);
  const c1 = await co(w, u, 'one_time'); assert.equal(c1.status, 502); assert.ok(!seen(c1), 'checkout failure body');
  fp.provider.post = async (p, b) => p === '/orders' ? { ...leaky(0, 'timeout'), retryable: true } : realPost(p, b);
  const c2 = await co(w, u, 'one_time'); assert.ok(!seen(c2)); assert.equal(c2.body.retryable, true);
  fp.provider.post = realPost;
  // cancel fails (several shapes)
  const A = (await co(w, u, 'auto_renew', AR)).body.subscription_id; await activate(fp, w, A);
  for (const [name, ans] of [['500', leaky(500)], ['timeout', { ...leaky(0, 'timeout'), retryable: true }], ['401', leaky(401)], ['429', leaky(429)], ['unknown 400', leaky(400)]]) {
    fp.provider.post = async (p, b) => /\/cancel$/.test(p) ? ans : realPost(p, b);
    const r = await w.flow.cancelAutoRenew(w.deps, { userId: u, actor: 'u' }); assert.ok(!seen(r), name + ' cancel response'); assert.ok(r.status >= 400);
    assert.ok(!w.alerts.some((a) => seen(a)), name + ': administrator alerts carry no provider text');
  }
  fp.provider.post = realPost;
  // payment read fails: the thrown error is a short code, not the provider's body
  fp.provider.get = async () => leaky(503); const e = await w.flow.settleRazorpayPayment(w.deps, { paymentId: 'pay_x', ref: 'order_x', kind: 'order', userId: u, actor: 'x' }).catch((x) => x);
  assert.ok(/^gateway_read_failed:payment:unavailable$/.test(e.message) && !seen(e.message)); fp.provider.get = realGet;
  // a stored audit trail of failed attempts carries no provider text either
  const rows = await db.q(`select actor, action, target, detail::text d, last_error from access_audit_log l left join payment_mandates m on false order by l.id`).catch(() => []);
  assert.ok(!rows.some((r) => r.d && r.d.includes(MARK)), 'audit rows');
  // (the mandate row keeps the provider's short reason in last_error for administrators only: it is never part of a response; length is capped)
  assert.ok((await db.q(`select 1 from payment_mandates where length(coalesce(last_error,'')) > 300`)).length === 0);
  await db.close();
});
