// Store environment isolation (audit finding F1) and one-active-claim notification handling (F9), on a REAL PostgreSQL, driving the same storeflow.mjs the Edge Functions run.
// What this proves: in a production database an Apple Sandbox transaction, a Google licence-tester purchase and anything whose environment cannot be established never grant paid access,
// never enter the payment ledger or revenue, and cannot be replayed; the environment is immutable once recorded; a missing or contradictory configuration fails closed.
// What it does NOT prove: that Apple and Google report their environment exactly as the fakes do (that needs real sandbox purchases; see supabase/README-access.md, "Live integration limits").
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeStores, wireStore } from './support.mjs';
import { claimEvent, EventInFlight } from '../../supabase/functions/_shared/payflow.mjs';
import { resolveEntitlement, paidState, entitlementEnvs } from '../../supabase/functions/_shared/entitlement.mjs';
import { appleEnvironmentPolicy } from '../../supabase/functions/_shared/applejws.mjs';
import { AppleVerifyError } from '../../supabase/functions/_shared/appleerror.mjs';
import { googleEnvironment, appleEnvironment } from '../../supabase/functions/_shared/stores.mjs';
after(stopServer);

const DAY = 864e5;
const TOK = (n) => 'gp_token_' + String(n).padStart(24, '0');
const O = (n) => `GPA.${String(n).padStart(4, '0')}-0000-0000-00001`;
async function setup(mode) {
  const db = await freshDb(); const fs = fakeStores(); const w = wireStore(db, fs);
  if (mode) await db.q(`update ccu_deployment set store_mode=$1`, [mode]);
  return { db, fs, w, u: await db.user() };
}
const counts = async (db, u) => ({
  subs: Number((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1`, [u]))[0].n),
  tx: Number((await db.q(`select count(*)::int n from payment_transactions where user_id=$1`, [u]))[0].n),
  periods: Number((await db.q(`select count(*)::int n from store_periods where user_id=$1`, [u]))[0].n),
});
const googleBuy = (fs, u, n, o = {}) => fs.g.sub(TOK(n), { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(n), autoRenew: true, price: { code: 'INR', units: 79 }, ...o });
const appleBuy = (fs, u, id, o = {}) => fs.a.tx(id, { account: u, expiry: Date.now() + 28 * DAY, price: 79000, currency: 'INR', ...o });

test('E0. a fresh database is a PRODUCTION deployment', async () => {
  const { db } = await setup();
  assert.equal((await db.rpc('ccu_store_mode')), 'production');
  assert.deepEqual((await db.rpc('ccu_entitlement_envs')), ['Production']);
  assert.equal(await db.rpc('ccu_store_env_allowed', { p_env: 'Production' }), true);
  for (const e of ['Sandbox', 'Test', 'Unverified', null, 'Anything']) assert.equal(await db.rpc('ccu_store_env_allowed', { p_env: e }), false, String(e));
  await db.close();
});

test('E1. Apple Production purchase: grants paid access and is recorded as Production', async () => {
  const { db, fs, w, u } = await setup();
  appleBuy(fs, u, '2000000700000001');
  const r = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000001' });
  assert.equal(r.status, 200);
  assert.equal((await db.q(`select subscription_status s, environment e from user_subscriptions where user_id=$1`, [u]))[0].s, 'active');
  assert.deepEqual((await db.q(`select environment from user_subscriptions where user_id=$1 union all select environment from store_periods where user_id=$1 union all select environment from payment_transactions where user_id=$1`, [u])).map((x) => x.environment), ['Production', 'Production', 'Production']);
  await db.close();
});

test('E2. Apple Sandbox purchase in PRODUCTION: refused, nothing granted, nothing in the payment ledger, the refusal recorded and audited', async () => {
  const { db, fs, w, u } = await setup();
  appleBuy(fs, u, '2000000700000002', { environment: 'Sandbox' });
  const r = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000002' });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'store_environment_not_allowed');
  assert.deepEqual(await counts(db, u), { subs: 0, tx: 0, periods: 0 });
  const rej = await db.q(`select platform, environment, reason from store_env_rejections`); assert.deepEqual(rej, [{ platform: 'apple', environment: 'Sandbox', reason: 'not_allowed_in_production' }]);
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='store_environment_rejected'`))[0].n, 1);
  await db.close();
});

test('E3. Google commercial purchase: grants and is recorded as Production', async () => {
  const { db, fs, w, u } = await setup();
  googleBuy(fs, u, 1);
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: TOK(1) });
  assert.equal(r.status, 200);
  assert.equal((await db.q(`select subscription_status s, environment e from user_subscriptions where user_id=$1`, [u]))[0].e, 'Production');
  assert.equal((await db.q(`select environment e from store_periods where user_id=$1`, [u]))[0].e, 'Production');
  await db.close();
});

test('E4. Google licence-tester purchase (testPurchase present) in PRODUCTION: refused; it can neither create a subscription nor a ledger row, and a notification about it changes nothing', async () => {
  const { db, fs, w, u } = await setup();
  googleBuy(fs, u, 2, { testPurchase: true });
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: TOK(2) });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'store_environment_not_allowed');
  assert.deepEqual(await counts(db, u), { subs: 0, tx: 0, periods: 0 });
  assert.deepEqual((await db.q(`select environment from store_env_rejections`)), [{ environment: 'Test' }]);
  // the same purchase arriving as a real-time notification is not applied either (the owner is unknown: nothing is attached)
  const out = await w.google('e4-msg', { version: '1.0', packageName: 'com.ccu.app', eventTimeMillis: String(Date.now()), subscriptionNotification: { version: '1.0', notificationType: 4, purchaseToken: TOK(2), subscriptionId: 'ccu_monthly' } });
  assert.ok(!/purchased|renewed|active/.test(String(out)), String(out));
  assert.deepEqual(await counts(db, u), { subs: 0, tx: 0, periods: 0 });
  await db.close();
});

test('E5. unknown environment: nothing is granted, the order is held as Unverified for reconciliation, and a later concrete reading classifies it once', async () => {
  const { db, fs, w, u } = await setup();
  appleBuy(fs, u, '2000000700000003', { environment: 'SomethingNew' });
  const r = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000003' });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'store_environment_unverified');
  assert.deepEqual(await counts(db, u), { subs: 0, tx: 0, periods: 1 });
  const p = (await db.q(`select environment, reconcile_required, reconcile_reason from store_periods where user_id=$1`, [u]))[0];
  assert.deepEqual(p, { environment: 'Unverified', reconcile_required: true, reconcile_reason: 'environment_unverified' });
  assert.equal((await db.rpc('ccu_store_report', {})).unverified_environment_orders.length, 1);
  // Apple now reports it as Production: it is classified, and only then does it grant
  appleBuy(fs, u, '2000000700000003', { environment: 'Production' });
  assert.equal((await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000003' })).status, 200);
  assert.deepEqual(await counts(db, u), { subs: 1, tx: 1, periods: 1 });
  assert.equal((await db.q(`select environment from store_periods where user_id=$1`, [u]))[0].environment, 'Production');
  // a Google response whose shape cannot establish "commercial" is Unverified too
  assert.equal(googleEnvironment({}), 'Unverified'); assert.equal(googleEnvironment({ subscriptionState: 'X', lineItems: [] }), 'Unverified'); assert.equal(googleEnvironment(null), 'Unverified');
  assert.equal(googleEnvironment({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{}] }), 'Production');
  assert.equal(googleEnvironment({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{}], testPurchase: {} }), 'Test');
  assert.equal(appleEnvironment('Xcode'), 'Unverified'); assert.equal(appleEnvironment(undefined), 'Unverified'); assert.equal(appleEnvironment('Sandbox'), 'Sandbox');
  await db.close();
});

test('E6. environment mismatch: a recorded order cannot be re-presented under another environment, and a recorded environment cannot be edited', async () => {
  const { db, w, u } = await setup('staging');
  const period = (env) => ({ order_id: 'ORD-MIS-1', purchased_at: new Date().toISOString(), period_end: new Date(Date.now() + 28 * DAY).toISOString(), price_micros: 79000000, currency: 'INR', price_source: 'apple_transaction', event_at: new Date().toISOString(), environment: env });
  const row = { subscription_status: 'active', verification_status: 'verified', mandate_status: 'active', platform: 'apple', purchase_reference: 'ORIG-MIS', expiry_date: new Date(Date.now() + 28 * DAY).toISOString(), auto_renew_status: true, product_id: 'ccu_monthly' };
  const a = await db.rpc('ccu_store_commit', { p_user: u, p_platform: 'apple', p_ref: 'ORIG-MIS', p_expected_version: null, p_row: row, p_period: period('Sandbox'), p_actor: 'test' });
  assert.equal(a.error, undefined);
  const b = await db.rpc('ccu_store_commit', { p_user: u, p_platform: 'apple', p_ref: 'ORIG-MIS', p_expected_version: null, p_row: row, p_period: period('Test'), p_actor: 'test' });
  assert.equal(b.error, 'environment_mismatch');
  assert.equal((await db.q(`select count(*)::int n from store_periods where order_id='ORD-MIS-1'`))[0].n, 1);
  assert.equal((await db.q(`select environment from store_periods where order_id='ORD-MIS-1'`))[0].environment, 'Sandbox');
  // direct edits of the recorded environment are refused by the database itself
  for (const t of ['store_periods', 'payment_transactions', 'user_subscriptions']) {
    await assert.rejects(db.q(`update ${t} set environment='Production' where environment='Sandbox'`), /can never be changed/, t);
  }
  await db.close();
});

test('E7. replay between environments: a Sandbox order recorded in staging cannot be replayed into production, and grants nothing there', async () => {
  const { db, fs, w, u } = await setup('staging');
  appleBuy(fs, u, '2000000700000004', { environment: 'Sandbox' });
  assert.equal((await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000004' })).status, 200, 'staging accepts Sandbox');
  assert.equal((await db.q(`select environment from user_subscriptions where user_id=$1`, [u]))[0].environment, 'Sandbox');
  // staging entitlement: counts. production entitlement: the same row does not.
  const sub = (await db.q(`select * from user_subscriptions where user_id=$1`, [u]))[0];
  const now = Date.now();
  assert.equal(paidState([{ ...sub, verification_status: 'verified', expiry_date: new Date(now + DAY).toISOString() }], now, entitlementEnvs('staging')).active, true);
  assert.equal(paidState([{ ...sub, verification_status: 'verified', expiry_date: new Date(now + DAY).toISOString() }], now, entitlementEnvs('production')).active, false, 'a Sandbox row never grants production paid access');
  assert.equal(paidState([{ ...sub, verification_status: 'verified', expiry_date: new Date(now + DAY).toISOString() }], now, entitlementEnvs(undefined)).active, false, 'an unknown mode is production');
  // the database is switched to production and the Sandbox transaction is presented again
  await db.q(`update ccu_deployment set store_mode='production'`);
  const replay = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000004' });
  assert.equal(replay.status, 403); assert.equal(replay.body.error, 'store_environment_not_allowed');
  // a Sandbox order id presented as Production is a mismatch (never a quiet re-label)
  await db.q(`update ccu_deployment set store_mode='staging'`);
  const lie = await db.rpc('ccu_store_commit', { p_user: u, p_platform: 'apple', p_ref: sub.purchase_reference, p_expected_version: null, p_row: null, p_period: { order_id: '2000000700000004', purchased_at: new Date().toISOString(), period_end: new Date(now + DAY).toISOString(), environment: 'Production', event_at: new Date().toISOString() }, p_actor: 'test' });
  assert.ok(['environment_mismatch', 'store_environment_not_allowed'].includes(lie.error), JSON.stringify(lie));
  await db.close();
});

test('E8. missing or contradictory configuration fails closed: the Apple policy is Production unless the database says staging, and the setting can never widen it', async () => {
  assert.deepEqual(appleEnvironmentPolicy(undefined, 'production'), ['Production']);
  assert.deepEqual(appleEnvironmentPolicy('', undefined), ['Production']);
  assert.deepEqual(appleEnvironmentPolicy('Production', 'production'), ['Production']);
  assert.deepEqual(appleEnvironmentPolicy('Sandbox', 'staging'), ['Sandbox']);
  for (const [raw, mode, code] of [['Production,Sandbox', 'production', 'not_configured:environment_policy_production'], ['Sandbox', 'production', 'not_configured:environment_policy_production'], ['Production', 'staging', 'not_configured:environment_policy_staging'], ['Xcode', 'production', 'not_configured:environment_invalid'], ['LocalTesting', 'staging', 'not_configured:environment_invalid'], ['Nonsense', 'production', 'not_configured:environment_invalid']]) {
    assert.throws(() => appleEnvironmentPolicy(raw, mode), (e) => e instanceof AppleVerifyError && e.code === code, `${raw}/${mode}`);
  }
  // no deployment row at all: production
  const { db } = await setup();
  await db.q(`delete from ccu_deployment`);
  assert.equal(await db.rpc('ccu_store_mode'), 'production');
  assert.deepEqual(await db.rpc('ccu_entitlement_envs'), ['Production']);
  await db.q(`insert into ccu_deployment (id, store_mode) values (true, 'production')`);
  // an invalid mode cannot be stored
  await assert.rejects(db.q(`update ccu_deployment set store_mode='anything'`));
  // the browser-facing roles cannot reach any of it
  for (const f of ['ccu_store_mode()', 'ccu_event_claim(text, text, text, interval)']) {
    assert.equal((await db.q(`select has_function_privilege('anon', 'public.${f}', 'execute') a, has_function_privilege('authenticated', 'public.${f}', 'execute') b`))[0].a, false, f);
  }
  await db.close();
});

test('E9. production rejects EVERY test transaction, and none of them reaches revenue or entitlement', async () => {
  const { db, fs, w, u } = await setup();
  const u2 = await db.user(), u3 = await db.user();
  appleBuy(fs, u, '2000000700000010', { environment: 'Sandbox' });
  googleBuy(fs, u2, 10, { testPurchase: true });
  appleBuy(fs, u3, '2000000700000011', { environment: 'Xcode' });
  const rs = [await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000010' }), await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: TOK(10) }), await w.flow.verifyApplePurchase(w.deps, { userId: u3, transactionId: '2000000700000011' })];
  assert.deepEqual(rs.map((r) => r.body.error), ['store_environment_not_allowed', 'store_environment_not_allowed', 'store_environment_unverified']);
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions`))[0].n, 0);
  assert.equal((await db.q(`select count(*)::int n from payment_transactions`))[0].n, 0);
  assert.equal((await db.q(`select coalesce(sum(amount_paise),0)::int n from payment_transactions where environment='Production'`))[0].n, 0, 'commercial revenue is zero');
  const rep = await db.rpc('ccu_store_report', {}); assert.equal(rep.store_mode, 'production'); assert.equal(rep.environment_rejections.length, 2);
  // a commercial purchase next to them is the only revenue
  const u4 = await db.user(); googleBuy(fs, u4, 11);
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u4, token: TOK(11) })).status, 200);
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where environment='Production'`))[0].n, 1);
  // entitlement: only the commercial row counts
  const subs = await db.q(`select * from user_subscriptions`);
  assert.equal(subs.length, 1);
  await db.close();
});

test('E10. staging accepts Sandbox and Test, and refuses a Production transaction', async () => {
  const { db, fs, w, u } = await setup('staging');
  const u2 = await db.user(), u3 = await db.user();
  appleBuy(fs, u, '2000000700000020', { environment: 'Sandbox' }); googleBuy(fs, u2, 20, { testPurchase: true }); appleBuy(fs, u3, '2000000700000021', { environment: 'Production' });
  assert.equal((await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000700000020' })).status, 200);
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: TOK(20) })).status, 200);
  const r = await w.flow.verifyApplePurchase(w.deps, { userId: u3, transactionId: '2000000700000021' });
  assert.equal(r.status, 403, 'a real purchase is never accepted by a staging database');
  assert.deepEqual((await db.q(`select environment from user_subscriptions order by environment`)).map((x) => x.environment), ['Sandbox', 'Test']);
  // none of it is commercial revenue
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where environment='Production'`))[0].n, 0);
  await db.close();
});

test('E11. resolveEntitlement itself ignores a test-environment subscription in a production database', async () => {
  const now = Date.now();
  const sub = (environment) => ({ platform: 'apple', subscription_status: 'active', verification_status: 'verified', expiry_date: new Date(now + DAY).toISOString(), environment });
  const base = { now, config: {}, beta: null, trial: null, ledgerSeconds: 0 };
  for (const env of ['Sandbox', 'Test', 'Unverified']) assert.notEqual(resolveEntitlement({ ...base, subscriptions: [sub(env)], storeMode: 'production' }).access, 'paid', env);
  assert.equal(resolveEntitlement({ ...base, subscriptions: [sub('Production')], storeMode: 'production' }).access, 'paid');
});

// ---------------------------------------------------------------- F9. one active claim per notification
test('F9a. simultaneous deliveries of one notification: exactly one is claimed, the rest are in flight; after it finishes, all are duplicates', async () => {
  const { db } = await setup();
  const rs = await Promise.all(Array.from({ length: 12 }, () => db.rpc('ccu_event_claim', { p_key: 'apple:race-1', p_gateway: 'apple', p_type: 'DID_RENEW' })));
  assert.equal(rs.filter((x) => x === 'claimed').length, 1); assert.equal(rs.filter((x) => x === 'in_flight').length, 11);
  await db.q(`update payment_events set processed_at=now(), outcome='ok' where event_key='apple:race-1'`);
  assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 5 }, () => db.rpc('ccu_event_claim', { p_key: 'apple:race-1', p_gateway: 'apple', p_type: 'DID_RENEW' }))))], ['duplicate']);
  assert.equal((await db.q(`select count(*)::int n from payment_events where event_key='apple:race-1'`))[0].n, 1);
  await db.close();
});

test('F9b. a failed delivery is recoverable, an abandoned claim is taken over after the stale window, and a fresh claim is never stolen', async () => {
  const { db } = await setup();
  const claim = () => db.rpc('ccu_event_claim', { p_key: 'google_play:m-1', p_gateway: 'google_play', p_type: 't' });
  assert.equal(await claim(), 'claimed'); assert.equal(await claim(), 'in_flight');
  await db.q(`update payment_events set processed_at=null, outcome='failed:boom' where event_key='google_play:m-1'`);
  assert.equal(await claim(), 'claimed', 'a failed delivery is processed again');
  assert.equal(await claim(), 'in_flight');
  await db.q(`update payment_events set claimed_at = now() - interval '10 minutes' where event_key='google_play:m-1'`);
  assert.equal(await claim(), 'claimed', 'the worker that held the claim died: another delivery takes over');
  assert.equal(await claim(), 'in_flight');
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => claimEvent(db.rpc, 'x:1', 'x', 't'))).then((a) => a.map((v) => v.inFlight).sort()), [false, true, true]);
  await db.close();
});

test('F9c. an in-flight duplicate does NOT run the business logic a second time, and a failure leaves the event retryable', async () => {
  const { db, fs, w, u } = await setup();
  googleBuy(fs, u, 30); await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: TOK(30) });
  let release; const gate = new Promise((r) => { release = r; }); let reads = 0, entered; const inside = new Promise((r) => { entered = r; });
  const slow = w.deps.google.subscription;
  w.deps.google = { ...w.deps.google, async subscription(t) { reads++; entered(); await gate; return slow(t); } };
  const msg = { version: '1.0', packageName: 'com.ccu.app', eventTimeMillis: String(Date.now()), subscriptionNotification: { version: '1.0', notificationType: 2, purchaseToken: TOK(30), subscriptionId: 'ccu_monthly' } };
  const first = w.google('f9c', msg); await inside;
  await assert.rejects(w.google('f9c', msg), (e) => e instanceof EventInFlight, 'the second delivery is answered 5xx, so the sender retries later');
  assert.equal(reads, 1, 'the store was read once: the business logic ran once');
  assert.equal((await db.q(`select outcome, processed_at from payment_events where event_key='google_play:f9c'`))[0].processed_at, null, 'the in-flight rejection did not touch the running claim');
  release(); await first;
  assert.equal(await w.google('f9c', msg), 'duplicate');
  // a failed run: the store cannot be read -> the event is marked failed and the redelivery is processed
  fs.g.readFailures = 1; const msg2 = { ...msg, eventTimeMillis: String(Date.now() + 5) };
  w.deps.google = { ...w.deps.google, subscription: slow };
  await assert.rejects(w.google('f9c-2', msg2));
  assert.match((await db.q(`select outcome from payment_events where event_key='google_play:f9c-2'`))[0].outcome, /^failed:/);
  assert.notEqual(await w.google('f9c-2', msg2), 'duplicate', 'the redelivery is processed');
  assert.equal(await w.google('f9c-2', msg2), 'duplicate', 'and then it is a duplicate');
  await db.close();
});
