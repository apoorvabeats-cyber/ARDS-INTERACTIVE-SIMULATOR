// Scenarios 1, 2, 3, 10, 11, 12 (+ the legacy captured-but-unapplied recovery). REAL PostgreSQL; concurrency uses separate connections.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, buy, hook, expiryOf, periods, PRICE, addMonth } from './support.mjs';
after(stopServer);

const setup = async () => { const db = await freshDb(), fp = fakeRazorpay(), w = wire(db, fp), u = await db.user(); return { db, fp, w, u }; };
const near = (a, b, ms = 5000) => assert.ok(Math.abs(a - b) <= ms, `${new Date(a).toISOString()} should be within ${ms}ms of ${new Date(b).toISOString()}`);

test('1. a failure while the entitlement is being written leaves NOTHING half-applied, and the retry applies the payment', async () => {
  const { db, fp, w, u } = await setup();
  const co = await w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode: 'one_time', body: {} });
  const pay = fp.state.capture({ order_id: co.body.order_id, notes: { user_id: u } });
  // make the subscription write fail exactly once, the way a dropped connection or a constraint error would
  // (a sequence is not rolled back with the transaction, so "fail the first time only" holds across the retry)
  await db.q(`create sequence fail_seq; grant usage, select, update on sequence fail_seq to service_role;
    create function boom() returns trigger language plpgsql as $$ begin if nextval('fail_seq') = 1 then raise exception 'simulated entitlement write failure'; end if; return new; end $$;
    create trigger boom before insert or update on user_subscriptions for each row execute function boom();`);
  const body = hook.paymentCaptured(pay);
  await assert.rejects(() => w.webhook(body, 'evt_A'), /simulated|ccu|rpc|entitlement/i);       // the first delivery fails: the function answers 500 and Razorpay will retry
  const afterFail = await db.q(`select payment_status, transaction_id, applied_at from payment_transactions where order_id = $1`, [co.body.order_id]);
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].transaction_id, null, 'the payment is not recorded as captured without its entitlement (one transaction, rolled back)');
  assert.equal((await db.q(`select count(*)::int n from payment_periods`))[0].n, 0);
  assert.equal(await expiryOf(db, u), null);
  const ev = await db.q(`select processed_at, outcome from payment_events where event_key = 'razorpay:evt_A'`);
  assert.equal(ev[0].processed_at, null, 'a delivery that failed is NOT marked processed');
  assert.match(ev[0].outcome, /^failed:/);
  const retry = await w.webhook(body, 'evt_A');                                                  // Razorpay delivers the same event again
  assert.equal(retry.duplicate, false, 'the retry is processed, not skipped as a duplicate');
  assert.deepEqual(retry.outcomes, ['applied']);
  near(await expiryOf(db, u), addMonth(Date.now()), 60000);
  assert.equal((await db.q(`select count(*)::int n from payment_periods`))[0].n, 1);
  await db.close();
});

test('2. a payment recorded as captured but never applied (an older version of the code) is found and applied by the retry and by the admin reconcile', async () => {
  const { db, fp, w, u } = await setup();
  const pay = fp.state.capture({ order_id: 'order_legacy_1', notes: { user_id: u } });
  await db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status)
              values ($1,$1,'razorpay',$2,'order_legacy_1',$3,'captured','CCU_MONTHLY','order_legacy_1','captured')`, [u, pay.id, PRICE]);        // the old claim step ran; the entitlement step never did
  await db.q(`update payment_transactions set applied_at = null, captured_at = null where transaction_id = $1`, [pay.id]);
  assert.equal(await expiryOf(db, u), null, 'the customer paid and has no access: the bug being fixed');
  const un = await db.rpc('ccu_unapplied');
  assert.deepEqual(un.payments.map((p) => p.payment_id), [pay.id], 'the reconcile list shows exactly this payment');
  // admin reconcile needs a reason and the provider's confirmation
  assert.equal((await w.flow.adminReconcilePayment(w.deps, { paymentId: pay.id, admin: 'admin@ccu.example', reason: 'x' })).status, 400);
  const r = await w.flow.adminReconcilePayment(w.deps, { paymentId: pay.id, admin: 'admin@ccu.example', reason: 'customer paid, no access; found by the reconcile list' });
  assert.equal(r.status, 200); assert.equal(r.body.result, 'recovered');
  near(await expiryOf(db, u), addMonth(Date.now()), 60000);
  assert.deepEqual((await db.rpc('ccu_unapplied')).payments, []);
  const log = await db.q(`select actor, action, target, detail from access_audit_log where action = 'payment_recovered'`);
  assert.equal(log.length, 1); assert.equal(log[0].actor, 'admin@ccu.example'); assert.equal(log[0].target, pay.id);
  assert.equal(log[0].detail.user_id, u); assert.match(log[0].detail.reason, /customer paid/);
  const again = await w.flow.adminReconcilePayment(w.deps, { paymentId: pay.id, admin: 'admin@ccu.example', reason: 'running it twice must change nothing' });
  assert.equal(again.body.result, 'duplicate');
  near(await expiryOf(db, u), addMonth(Date.now()), 60000);
  await db.close();
});

test('2b. the same legacy payment is ALSO recovered by an ordinary webhook retry', async () => {
  const { db, fp, w, u } = await setup();
  const pay = fp.state.capture({ order_id: 'order_legacy_2', notes: { user_id: u } });
  await db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status) values ($1,$1,'razorpay',$2,'order_legacy_2',$3,'captured','CCU_MONTHLY','order_legacy_2','captured')`, [u, pay.id, PRICE]);
  await db.q(`update payment_transactions set applied_at = null, captured_at = null where transaction_id = $1`, [pay.id]);
  const r = await w.webhook(hook.paymentCaptured(pay));
  assert.deepEqual(r.outcomes, ['recovered']);
  near(await expiryOf(db, u), addMonth(Date.now()), 60000);
  await db.close();
});

test('3. a duplicate webhook, a second event id for the same payment, and verify-payment racing the webhook can never extend access twice', async () => {
  const { db, fp, w, u } = await setup();
  const b = await buy(db, fp, w, u);
  const e1 = await expiryOf(db, u);
  assert.equal(b.result.status, 'applied');
  const body = hook.paymentCaptured(fp.state.payments[b.paymentId]);
  assert.deepEqual((await w.webhook(body, 'evt_1')).outcomes, ['duplicate']);                   // the webhook after verify-payment: same payment, new event id
  const same = await w.webhook(body, 'evt_1'); assert.equal(same.duplicate, true);              // the very same delivery again
  // five deliveries at once, different event ids
  await Promise.all([2, 3, 4, 5, 6].map((i) => w.webhook(body, 'evt_' + i)));
  assert.equal(await expiryOf(db, u), e1, 'access was extended exactly once');
  assert.equal((await db.q(`select count(*)::int n from payment_periods where payment_id = $1`, [b.paymentId]))[0].n, 1);
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where transaction_id = $1`, [b.paymentId]))[0].n, 1);
  assert.equal(w.sent.filter((m) => m.kind === 'success').length, 1, 'one receipt email');
  await db.close();
});

test('10. two browser tabs starting a purchase at the same moment get ONE order', async () => {
  const { db, fp, w, u } = await setup();
  const rs = await Promise.all([1, 2, 3, 4].map(() => w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode: 'one_time', body: {} })));
  assert.equal(fp.state.calls.filter((c) => c[1] === '/orders').length, 1, 'the provider created one order');
  const open = await db.q(`select order_id from payment_transactions where user_id=$1 and payment_status='created'`, [u]);
  assert.equal(open.length, 1);
  const okIds = new Set(rs.filter((r) => r.status === 200).map((r) => r.body.order_id));
  assert.ok(okIds.size === 1 && okIds.has(open[0].order_id), 'every success points at the same order');
  for (const r of rs.filter((r) => r.status !== 200)) assert.equal(r.body.error, 'checkout_in_progress');
  const again = await w.flow.beginCheckout(w.deps, { userId: u, email: 'a@b.c', mode: 'one_time', body: {} });     // the second tab, later: reuses the open order
  assert.equal(again.body.order_id, open[0].order_id); assert.equal(fp.state.calls.filter((c) => c[1] === '/orders').length, 1);
  await db.close();
});

// an order whose attempt was abandoned (or failed) and which the person later paid anyway: a legitimate second payment, with its own order row
const lateOrder = (db, u, orderId) => db.q(`insert into payment_transactions (user_id, account_ref, gateway, order_id, amount_paise, payment_status, plan_id, purchase_reference, kind, failure_reason)
  values ($1,$1,'razorpay',$2,$3,'failed','CCU_MONTHLY',$2,'order','abandoned')`, [u, orderId, PRICE]);

test('11. two simultaneous FIRST-time purchases create one subscription row and keep both payments', async () => {
  const { db, fp, w, u } = await setup();
  const pays = [];
  for (const o of ['order_first_A', 'order_first_B']) { await lateOrder(db, u, o); pays.push(fp.state.capture({ order_id: o, notes: { user_id: u } })); }
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1`, [u]))[0].n, 0, 'a genuine first-time purchase: no row yet');
  const rs = await Promise.all(pays.map((p) => w.flow.settleRazorpayPayment(w.deps, { paymentId: p.id, ref: p.order_id, kind: 'order', actor: 'gateway:razorpay' })));
  assert.deepEqual(rs.map((r) => r.status).sort(), ['applied', 'applied']);
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1 and platform='web'`, [u]))[0].n, 1, 'one row, not two');
  assert.equal((await periods(db, u)).length, 2, 'both payments are in the ledger');
  near(await expiryOf(db, u), addMonth(addMonth(Date.now())), 60000);
  await db.close();
});

test('12. five payments settling at the same moment: none overwrites another, the expiry is exactly five months, and retrying them all changes nothing', async () => {
  const { db, fp, w, u } = await setup();
  const pays = [];
  for (let i = 0; i < 5; i++) { const o = 'order_conc_' + i; await lateOrder(db, u, o); pays.push(fp.state.capture({ order_id: o, notes: { user_id: u } })); }
  await Promise.all(pays.map((p) => w.flow.settleRazorpayPayment(w.deps, { paymentId: p.id, ref: p.order_id, kind: 'order', actor: 'gateway:razorpay' })));
  const ps = await periods(db, u);
  assert.equal(ps.length, 5); assert.ok(ps.every((x) => x.status === 'valid'));
  for (let i = 1; i < ps.length; i++) assert.equal(new Date(ps[i].period_start).getTime(), new Date(ps[i - 1].period_end).getTime(), 'consecutive months, no gap and no overlap');
  let t = Date.now(); for (let i = 0; i < 5; i++) t = addMonth(t);
  near(await expiryOf(db, u), t, 60000);
  const before = await expiryOf(db, u);
  await Promise.all(pays.flatMap((p) => [0, 1].map(() => w.flow.settleRazorpayPayment(w.deps, { paymentId: p.id, ref: p.order_id, kind: 'order', actor: 'gateway:razorpay' }))));
  assert.equal(await expiryOf(db, u), before);
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1`, [u]))[0].n, 1);
  await db.close();
});

test('4a. the database guarantees the store-subscription path relies on: one row per (account, platform), and a stale compare-and-swap updates nothing', async () => {
  const { db, u } = await setup();
  const ins = () => db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, version) values ($1,$1,'google_play','ccu_monthly','tok_' || gen_random_uuid()::text,'active','none',1) returning id`, [u]);
  const rs = await Promise.allSettled([ins(), ins(), ins()]);
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1, 'three simultaneous first-time inserts: exactly one wins');
  assert.ok(rs.filter((r) => r.status === 'rejected').every((r) => r.reason.code === '23505'), 'the others fail with a unique violation, which applyToSub retries as an update');
  const row = (await db.q(`select id, version from user_subscriptions where user_id=$1 and platform='google_play'`, [u]))[0];
  const cas = (v) => db.q(`update user_subscriptions set subscription_status = 'expired', version = $3 where id = $1 and version = $2 returning id`, [row.id, v, v + 1]);
  assert.equal((await cas(row.version)).length, 1, 'a current version updates');
  assert.equal((await cas(row.version)).length, 0, 'the same (now stale) version updates nothing, so applyToSub reads again and recalculates');
  await db.close();
});
