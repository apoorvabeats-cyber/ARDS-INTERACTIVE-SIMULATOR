// D3: Razorpay test/live isolation. Real PostgreSQL, the real migrations (payment-integrity, then ccu-razorpay-environment-isolation), payflow.mjs wired the way payio.ts wires it,
// and a fake Razorpay that has a MODE (fp.state.mode: 'live' | 'test') standing for the key the server holds.
// Rule under test: production database <-> live key <-> row environment 'Production'; staging database <-> test key <-> 'Test'. Anything else is refused and creates, reads and applies nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, buy, PRICE, hook } from './support.mjs';
import * as flow from '../../supabase/functions/_shared/payflow.mjs';
import { GatewayEnvError } from '../../supabase/functions/_shared/gatewayenv.mjs';
after(stopServer);

async function setup({ store = 'production', mode = 'live' } = {}) {
  const db = await freshDb();
  if (store !== 'production') await db.q(`update ccu_deployment set store_mode=$1`, [store]);
  const fp = fakeRazorpay(); fp.state.mode = mode;
  const w = wire(db, fp);
  return { db, fp, w, u: await db.user() };
}
const rzpRows = (db) => db.q(`select gateway, environment, payment_status, transaction_id from payment_transactions where gateway = 'razorpay' order by created_at`);
const audits = (db, action) => db.q(`select actor, detail from access_audit_log where action = $1`, [action]);
const access = async (db, u) => (await db.q(`select count(*)::int n from user_subscriptions where user_id=$1 and platform='web' and expiry_date > now()`, [u]))[0].n;

test('R-1. production database + live key: the payment works and is recorded as Production', async () => {
  const { db, fp, w, u } = await setup();
  const b = await buy(db, fp, w, u);
  assert.equal(b.result.ok, true); assert.equal(b.result.status, 'applied');
  assert.deepEqual((await rzpRows(db)).map((r) => [r.environment, r.payment_status]), [['Production', 'captured']]);
  assert.equal(await access(db, u), 1);
  assert.equal((await audits(db, 'gateway_environment_mismatch')).length, 0);
  await db.close();
});

test('R-2. staging database + test key: the payment works and is recorded as Test', async () => {
  const { db, fp, w, u } = await setup({ store: 'staging', mode: 'test' });
  const b = await buy(db, fp, w, u);
  assert.equal(b.result.ok, true);
  assert.deepEqual((await rzpRows(db)).map((r) => r.environment), ['Test']);
  assert.equal(await access(db, u), 1, 'staging counts its own Test payments');
  await db.close();
});

test('R-3. production database + TEST key (the R1 misconfiguration): refused with 503, nothing created, Razorpay never called, audited', async () => {
  const { db, fp, w, u } = await setup({ mode: 'test' });
  const co = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  assert.deepEqual([co.status, co.body], [503, { error: 'gateway_environment_mismatch' }]);
  assert.equal(fp.state.calls.length, 0, 'no call reached the provider');
  assert.equal((await rzpRows(db)).length, 0, 'no order row');
  assert.equal(await access(db, u), 0);
  const a = await audits(db, 'gateway_environment_mismatch');
  assert.equal(a.length >= 1, true); assert.deepEqual([a[0].detail.key_mode, a[0].detail.expected], ['test', 'live']);
  await db.close();
});

test('R-4. production database whose key becomes a test key AFTER an order was opened: a test-mode payment grants nothing and is not recorded', async () => {
  const { db, fp, w, u } = await setup();                                     // properly configured when the order is opened
  const co = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  assert.equal(co.status, 200);
  fp.state.mode = 'test';                                                      // someone pastes a test key into production
  const pay = fp.state.capture({ order_id: co.body.order_id, amount: PRICE, notes: { user_id: u } });
  const callsBefore = fp.state.calls.length;
  const r = await flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: co.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' });
  assert.deepEqual([r.ok, r.status], [false, 'gateway_environment_mismatch']);
  assert.equal(fp.state.calls.length, callsBefore, 'the payment was never even read from the provider');
  assert.equal(await access(db, u), 0, 'a free test payment grants no access');
  assert.deepEqual((await rzpRows(db)).map((x) => x.payment_status), ['created'], 'the order stays open and unpaid');
  fp.state.mode = 'live';                                                      // the mistake is corrected: the gate opens and the SAME payment goes through the normal checks
  const ok = await flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: co.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' });
  assert.deepEqual([ok.ok, ok.status], [true, 'applied']);
  assert.equal(await access(db, u), 1);
  await db.close();
});

test('R-5. staging database + LIVE key: refused, no order, Razorpay never called (a live key can never move money from staging)', async () => {
  const { db, fp, w, u } = await setup({ store: 'staging', mode: 'live' });
  const co = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'auto_renew', body: {} });
  assert.deepEqual([co.status, co.body.error], [503, 'gateway_environment_mismatch'], 'auto-renew is refused too, before consent or plan are even read');
  const co2 = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  assert.deepEqual([co2.status, co2.body.error], [503, 'gateway_environment_mismatch']);
  assert.equal(fp.state.calls.length, 0);
  assert.equal((await rzpRows(db)).length, 0);
  await db.close();
});

test('R-6. an unknown, missing or malformed key mode is refused (fail closed), whatever the database is', async () => {
  for (const store of ['production', 'staging']) for (const bad of [null, undefined, '', 'sandbox', 'LIVE', 'rzp_live_x']) {
    const { db, fp, w, u } = await setup({ store });
    fp.state.mode = bad;
    const co = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
    assert.deepEqual([co.status, co.body.error], [503, 'gateway_environment_unknown'], `${store} / ${String(bad)}`);
    assert.equal(fp.state.calls.length, 0); assert.equal((await rzpRows(db)).length, 0);
    await db.close();
  }
});

test('R-7. the DATABASE refuses on its own: the writers raise without the key mode or with the wrong one, and the old signatures are gone', async () => {
  const { db, u } = await setup();
  const plan = await db.rpc('ccu_active_plan');
  const begin = (extra) => db.rpc('ccu_begin_checkout', { p_user: u, p_mode: 'one_time', p_amount: plan.price_paise, p_plan_id: plan.plan_id, p_plan_version: plan.version, p_terms_version: 'v', p_consent_version: '-', p_consent_sha: '-', ...extra });
  await assert.rejects(begin({}), /gateway_environment_unknown/);
  await assert.rejects(begin({ p_key_mode: 'test' }), /gateway_environment_mismatch/);
  await assert.rejects(begin({ p_key_mode: 'banana' }), /gateway_environment_unknown/);
  const settle = (extra) => db.rpc('ccu_settle_payment', { p_user: u, p_gateway: 'razorpay', p_payment_id: 'pay_x1', p_order_ref: 'order_x1', p_amount: PRICE, p_method: 'upi', p_kind: 'order', ...extra });
  await assert.rejects(settle({}), /gateway_environment_unknown/);
  await assert.rejects(settle({ p_key_mode: 'test' }), /gateway_environment_mismatch/);
  assert.equal((await rzpRows(db)).length, 0, 'nothing was written by any refused call');
  assert.equal((await settle({ p_key_mode: 'live' })).status, 'applied', 'the correct mode works');
  const old = await db.q(`select to_regprocedure('public.ccu_settle_payment(uuid,text,text,text,int,text,text,timestamptz,timestamptz,text,text)') a, to_regprocedure('public.ccu_begin_checkout(uuid,text,int,text,int,text,text,text)') b`);
  assert.deepEqual([old[0].a, old[0].b], [null, null]);
  await db.close();
});

test('R-8. a trigger refuses any Razorpay row whose environment is not this database\'s, whoever writes it; recorded environments cannot be changed', async () => {
  const ins = (db, env) => db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, kind, environment) values ($1,$1,'razorpay',$2,$3,58000,'captured','CCU_MONTHLY','order',$4)`, [env.u, 'pay_t' + Math.random().toString(36).slice(2, 9), 'order_t' + Math.random().toString(36).slice(2, 9), env.e]);
  const prod = await setup(); const stg = await setup({ store: 'staging', mode: 'test' });
  await assert.rejects(ins(prod.db, { u: prod.u, e: 'Test' }), /gateway_environment_mismatch/);
  await assert.rejects(ins(prod.db, { u: prod.u, e: 'Unverified' }), /gateway_environment_mismatch/);
  await assert.rejects(ins(stg.db, { u: stg.u, e: 'Production' }), /gateway_environment_mismatch/);
  await ins(prod.db, { u: prod.u, e: 'Production' }); await ins(stg.db, { u: stg.u, e: 'Test' });                  // the right label is accepted
  await assert.rejects(prod.db.q(`update payment_transactions set environment = 'Test' where gateway = 'razorpay'`), /can never be changed/);
  await prod.db.close(); await stg.db.close();
});

test('R-9. a webhook under the wrong key mode is not acknowledged and applies nothing; after the configuration is corrected the SAME delivery applies once', async () => {
  const { db, fp, w, u } = await setup();
  const co = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  const pay = fp.state.capture({ order_id: co.body.order_id, amount: PRICE, notes: { user_id: u } });
  fp.state.mode = 'test';
  await assert.rejects(w.webhook(hook.paymentCaptured(pay), 'evt_env_1'), (e) => e instanceof GatewayEnvError && e.code === 'gateway_environment_mismatch');
  assert.equal(await access(db, u), 0);
  assert.equal((await db.q(`select count(*)::int n from payment_events`))[0].n, 0, 'the delivery was not even claimed, so a retry is processed normally');
  fp.state.mode = 'live';
  assert.equal((await w.webhook(hook.paymentCaptured(pay), 'evt_env_1')).duplicate, false);
  assert.equal(await access(db, u), 1);
  assert.equal((await w.webhook(hook.paymentCaptured(pay), 'evt_env_1')).duplicate, true);
  assert.equal((await rzpRows(db)).length, 1);
  await db.close();
});

test('R-10. an order opened under one environment is never reused or settled after the database changes environment', async () => {
  const { db, fp, w, u } = await setup();
  const co = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  assert.equal(co.status, 200);
  await db.q(`update ccu_deployment set store_mode='staging'`); fp.state.mode = 'test';                    // a production backup restored into staging (R5/R6)
  const again = await flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} });
  assert.deepEqual([again.status, again.body.error], [503, 'gateway_environment_mismatch'], 'the Production-labelled open order is not reused');
  const pay = fp.state.capture({ order_id: co.body.order_id, amount: PRICE, notes: { user_id: u } });
  await assert.rejects(flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: co.body.order_id, kind: 'order', userId: u, actor: 'verify-payment' }), /gateway_environment_mismatch/);
  assert.equal(await access(db, u), 0);
  await db.close();
});

test('R-11. every other provider path is refused too: cancel, reconcile and the administrator actions never reach Razorpay under the wrong key mode', async () => {
  const { db, fp, w, u } = await setup({ mode: 'test' });
  const out = [];
  out.push(await flow.cancelAutoRenew(w.deps, { userId: u, actor: 'x@example.com' }));
  out.push(await flow.adminReconcilePayment(w.deps, { paymentId: 'pay_abc12345', admin: 'a@example.com', reason: 'checking the environment gate' }));
  out.push(await flow.adminRevokePayment(w.deps, { paymentId: 'pay_abc12345', admin: 'a@example.com', reason: 'checking the environment gate' }));
  out.push(await flow.adminRefreshDispute(w.deps, { disputeId: 'disp_abc12345', admin: 'a@example.com', reason: 'checking the environment gate' }));
  out.push(await flow.adminReconcileMandates(w.deps, { userId: u, admin: 'a@example.com', reason: 'checking the environment gate' }));
  out.push(await flow.adminMandateAction(w.deps, { ref: 'sub_abc12345', action: 'verify', admin: 'a@example.com', reason: 'checking the environment gate' }));
  for (const r of out) assert.deepEqual([r.status, r.body.error], [503, 'gateway_environment_mismatch']);
  assert.equal(fp.state.calls.length, 0, 'not one call reached the provider');
  await db.close();
});

test('R-12. the new functions are for the server key only', async () => {
  const { db } = await setup();
  for (const f of ['ccu_gateway_env_check(text,text)', 'ccu_payment_row_env(text)', 'ccu_payment_env()', 'ccu_settle_payment(uuid,text,text,text,integer,text,text,timestamptz,timestamptz,text,text,text)']) {
    for (const role of ['anon', 'authenticated']) {
      const has = await db.q(`select exists (select 1 from pg_roles where rolname = $1) e`, [role]);
      if (has[0].e) assert.equal((await db.q(`select has_function_privilege($1, $2, 'execute') x`, [role, 'public.' + f]))[0].x, false, `${role} may not run ${f}`);
    }
  }
  await db.close();
});

test('R-13. a missing deployment row means production (strict): a live key works, a test key is refused', async () => {
  const { db, fp, w, u } = await setup();
  await db.q(`delete from ccu_deployment`);
  assert.equal(await db.rpc('ccu_payment_env'), 'live');
  assert.equal((await buy(db, fp, w, u)).result.ok, true);
  fp.state.mode = 'test';
  assert.equal((await flow.beginCheckout(w.deps, { userId: await db.user(), email: 'y@example.com', mode: 'one_time', body: {} })).status, 503);
  await db.close();
});
