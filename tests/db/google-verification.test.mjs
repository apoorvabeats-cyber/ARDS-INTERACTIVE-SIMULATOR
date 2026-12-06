// Google Play billing: authoritative price/currency/order verification and deferred (early) voided notices, executed on a REAL PostgreSQL against a fake Google that answers
// like the Play Developer API (purchases.subscriptionsv2.get and orders.get; field names from developers.google.com/android-publisher/api-ref/rest/v3).
// What this proves: our code uses orders.get's total (never recurringPrice, never the website price), keeps the store's currency, ties every order to its purchase token and account,
// flags what Google cannot confirm instead of inventing it, and defers a void that arrives before the purchase is verified. What it does NOT prove: that Google behaves as the fake does.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeStores, wireStore } from './support.mjs';
after(stopServer);

const DAY = 864e5, GP = 'google_play';
const TOK = (n) => 'gp_token_' + String(n).padStart(24, '0');
const ms = (d) => new Date(d).getTime();
async function setup() { const db = await freshDb(); const fs = fakeStores(); const w = wireStore(db, fs); return { db, fs, w, u: await db.user(), u2: await db.user() }; }
const row = async (db, u) => (await db.q(`select * from user_subscriptions where user_id=$1 and platform=$2`, [u, GP]))[0];
const per = (db, u) => db.q(`select order_id, status, reversal_kind, price_micros::text as price_micros, currency, price_source, reconcile_required, reconcile_reason, product_id, base_plan_id from store_periods where user_id=$1 order by order_id`, [u]);
const gmsg = (token, notificationType, at) => ({ version: '1.0', packageName: 'com.ccu.app', eventTimeMillis: String(at), subscriptionNotification: { version: '1.0', notificationType, purchaseToken: token, subscriptionId: 'ccu_monthly' } });
const gvoid = (token, orderId, at, refundType = 1) => ({ version: '1.0', packageName: 'com.ccu.app', eventTimeMillis: String(at), voidedPurchaseNotification: { purchaseToken: token, orderId, productType: 1, refundType } });
const O = (n, k) => `GPA.${String(n).padStart(4, '0')}-0000-0000-0000${k}`;

test('G1. the price recorded is the amount PAID (orders.get total), not the plan\'s recurringPrice and not the website\'s 580 rupees; currency is Google\'s', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(1);
  // list price INR 199, but this order was bought with an introductory offer for INR 79: that is what was charged
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(1, 1), autoRenew: true, price: { code: 'INR', units: 79 }, listPrice: { code: 'INR', units: 199 }, basePlan: 'monthly-base' });
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal(r.status, 200); assert.equal(r.body.reconcile, null);
  assert.deepEqual((await per(db, u))[0], { order_id: O(1, 1), status: 'valid', reversal_kind: null, price_micros: '79000000', currency: 'INR', price_source: 'google_order', reconcile_required: false, reconcile_reason: null, product_id: 'ccu_monthly', base_plan_id: 'monthly-base' });
  const tx = (await db.q(`select amount_paise, store_price_micros::text m, store_currency c from payment_transactions where gateway=$1`, [GP]))[0];
  assert.equal(tx.m, '79000000'); assert.equal(tx.c, 'INR'); assert.equal(tx.amount_paise, 7900); assert.notEqual(tx.amount_paise, 58000);
  assert.match(w.sent.find((x) => x.kind === 'success').amountText, /^INR 79\.00$/);
  // a foreign currency, with tax included in the total, stays in that currency
  const e = await db.user(), t2 = TOK(2);
  fs.g.sub(t2, { account: e, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(2, 1), autoRenew: true, price: { code: 'EUR', units: 4, nanos: 190000000 }, listPrice: { code: 'EUR', units: 3, nanos: 490000000 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: e, token: t2 });
  const o2 = (await per(db, e))[0]; assert.equal(o2.price_micros, '4190000'); assert.equal(o2.currency, 'EUR');
  assert.equal((await db.q(`select amount_paise from payment_transactions where user_id=$1`, [e]))[0].amount_paise, 0, 'no rupee amount is invented for a euro purchase');
  // a free-trial order really cost nothing: 0 is recorded as 0 (verified), not as "unknown"
  const f = await db.user(), t3 = TOK(3);
  fs.g.sub(t3, { account: f, state: 'ACTIVE', expiry: Date.now() + 7 * DAY, order: O(3, 1), autoRenew: true, price: { code: 'INR', units: 0 }, listPrice: { code: 'INR', units: 199 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: f, token: t3 });
  const o3 = (await per(db, f))[0]; assert.equal(o3.price_micros, '0'); assert.equal(o3.price_source, 'google_order'); assert.equal(o3.reconcile_required, false);
  await db.close();
});

test('G2. when Google cannot confirm the amount, nothing is invented: price stays NULL, the order is flagged, access follows the subscription, and a later re-check completes it', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(10);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(10, 1), autoRenew: true, price: { code: 'INR', units: 79 }, listPrice: { code: 'INR', units: 199 } });
  fs.g.orderFailures = 1;                                                                                   // orders.get is down for this one read
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal(r.status, 200); assert.equal(r.body.reconcile, 'google_order_unreadable');
  const o = (await per(db, u))[0]; assert.equal(o.price_micros, null); assert.equal(o.currency, null); assert.equal(o.price_source, 'unverified'); assert.equal(o.reconcile_required, true);
  assert.equal((await row(db, u)).subscription_status, 'active', 'access is not withheld because a price could not be read');
  assert.equal((await db.q(`select store_price_micros from payment_transactions where user_id=$1`, [u]))[0].store_price_micros, null, 'the recurringPrice (199) was NOT used as a stand-in');
  const rep = await w.deps.rpc('ccu_store_report', {}); assert.equal(rep.orders_to_reconcile.length, 1); assert.equal(rep.orders_to_reconcile[0].reason, 'google_order_unreadable');
  // re-check while Google is still down: still flagged
  fs.g.orderFailures = 1; assert.deepEqual(await w.flow.recheckStoreOrders(w.deps, {}), { checked: 1, confirmed: 0, still_unverified: 1, reversed: 0, classified: 0 });
  // Google answers: the order is completed with the verified amount, once
  assert.deepEqual(await w.flow.recheckStoreOrders(w.deps, {}), { checked: 1, confirmed: 1, still_unverified: 0, reversed: 0, classified: 0 });
  const o2 = (await per(db, u))[0]; assert.equal(o2.price_micros, '79000000'); assert.equal(o2.currency, 'INR'); assert.equal(o2.price_source, 'google_order'); assert.equal(o2.reconcile_required, false);
  assert.equal((await db.q(`select amount_paise from payment_transactions where user_id=$1`, [u]))[0].amount_paise, 7900);
  assert.deepEqual(await w.flow.recheckStoreOrders(w.deps, {}), { checked: 0, confirmed: 0, still_unverified: 0, reversed: 0, classified: 0 }, 'nothing left to do');
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where user_id=$1`, [u]))[0].n, 1);
  await db.close();
});

test('G3. an order that belongs to a different purchase token, or whose id differs, is never used: no price, flagged, administrators told', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(20);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(20, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  fs.g.order(O(20, 1), { token: TOK(999), total: { code: 'INR', units: 1 } });                                // someone else's order under our order id
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t })).body.reconcile, 'order_token_mismatch');
  const o = (await per(db, u))[0]; assert.equal(o.price_micros, null); assert.equal(o.reconcile_required, true);
  assert.ok(w.alerts.some((a) => /did not match its purchase token/.test(a.subject)));
  fs.g.order(O(20, 1), { token: t, total: { code: 'INR', units: 79 } }); fs.g.orders[O(20, 1)].orderId = 'GPA.OTHER';
  assert.equal((await w.flow.recheckStoreOrders(w.deps, {})).confirmed, 0, 'an answer for a different order id completes nothing');
  await db.close();
});

test('G4. product, base plan, account and order ownership are checked: a wrong product, another account\'s token, or an order already owned by someone else is refused', async () => {
  const { db, fs, w, u, u2 } = await setup();
  const t = TOK(30);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(30, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  fs.g.tokens[t].lineItems[0].productId = 'some_other_product';
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t })).body.error, 'wrong_product'); assert.equal(await row(db, u), undefined);
  fs.g.tokens[t].lineItems[0].productId = 'ccu_monthly';
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: t })).status, 403, 'a token bound to another account (obfuscatedExternalAccountId) cannot be claimed');
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t })).status, 200);
  // a second token (account u2) that reports the SAME latest order id as u's recorded order: refused, not shared
  const t2 = TOK(31);
  fs.g.sub(t2, { account: u2, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(30, 1), autoRenew: true, price: { code: 'INR', units: 79 }, noOrder: true });
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: t2 });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'order_belongs_to_another_account'); assert.equal(await row(db, u2), undefined);
  assert.equal((await per(db, u)).length, 1);
  await db.close();
});

test('G5. expiry, cancellation and test purchases follow Google\'s own fields: cancelled keeps access to the store expiry; a licence-tester purchase never grants (see store-environment tests)', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(40), exp = Date.now() + 12 * DAY;
  fs.g.sub(t, { account: u, state: 'CANCELED', expiry: exp, order: O(40, 1), autoRenew: false, price: { code: 'INR', units: 79 }, cancelContext: true });
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal(r.status, 200); const s = await row(db, u);
  assert.equal(s.auto_renew_status, false); assert.equal(s.subscription_status, 'active'); assert.ok(Math.abs(ms(s.expiry_date) - exp) < 2000);
  w.setNow(exp + 2 * DAY);                                                                                  // time passes: Google now says the subscription has expired
  fs.g.sub(t, { state: 'EXPIRED' });
  await w.google('expired', gmsg(t, 13, exp + 2 * DAY));
  assert.equal((await row(db, u)).subscription_status, 'expired');
  await db.close();
});

test('G6. a refund Google reports on an order is checked against the order itself: refunded -> reversed; still PROCESSED -> set aside and reported; partial -> no change; unreadable -> retried', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(50);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 1 * DAY, order: O(50, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  fs.g.sub(t, { expiry: Date.now() + 30 * DAY, order: O(50, 2), price: { code: 'INR', units: 79 }, created: Date.now() + 1000 });
  await w.google('renew', gmsg(t, 2, Date.now() + 1000));
  // 1. a void notice for order 1 while Google's order says PROCESSED: contradicted -> nothing reversed, administrators told
  assert.match(await w.google('v-a', gvoid(t, O(50, 1), Date.now() + 2000)), /rejected:order_not_refunded/);
  assert.deepEqual((await per(db, u)).map((o) => o.status), ['valid', 'valid']); assert.ok(w.alerts.some((a) => /void notice was set aside/.test(a.subject)));
  // 2. PARTIALLY_REFUNDED: no change (a partial refund never shortens access)
  fs.g.order(O(50, 1), { state: 'PARTIALLY_REFUNDED' });
  assert.match(await w.google('v-b', gvoid(t, O(50, 1), Date.now() + 3000, 2)), /no_change:partially_refunded/); assert.deepEqual((await per(db, u)).map((o) => o.status), ['valid', 'valid']);
  // 3. an order that belongs to another token: rejected
  fs.g.order(O(50, 1), { state: 'REFUNDED', token: TOK(777) });
  assert.match(await w.google('v-c', gvoid(t, O(50, 1), Date.now() + 4000)), /rejected:order_token_mismatch/); assert.deepEqual((await per(db, u)).map((o) => o.status), ['valid', 'valid']);
  // 4. Google cannot be read: the notice is not acknowledged (500 -> Pub/Sub delivers again), nothing changes, and the retry works
  fs.g.order(O(50, 1), { state: 'REFUNDED', token: t });
  fs.g.orderFailures = 1;
  await assert.rejects(w.google('v-d', gvoid(t, O(50, 1), Date.now() + 5000)), /store_read_failed/);
  assert.deepEqual((await per(db, u)).map((o) => o.status), ['valid', 'valid']);
  assert.match(await w.google('v-d', gvoid(t, O(50, 1), Date.now() + 5000)), /voided:reversed/);
  assert.deepEqual((await per(db, u)).map((o) => [o.order_id.slice(-1), o.status]), [['1', 'reversed'], ['2', 'valid']], 'only the older, refunded order is reversed');
  assert.equal((await row(db, u)).subscription_status, 'active');
  // 5. Google has no record of the order (404): the authenticated notice is applied and audited as unconfirmed
  assert.match(await w.google('v-e', gvoid(t, O(50, 9), Date.now() + 6000)), /unconfirmed:reversed_before_seen/);
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='store_void_applied_unconfirmed'`))[0].n, 1);
  await db.close();
});

test('G7. the latest order already refunded when the purchase is first verified is recorded as reversed and never granted', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(60);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(60, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  fs.g.order(O(60, 1), { state: 'REFUNDED' });
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal(r.status, 200); assert.equal(r.body.state, 'refunded');
  const s = await row(db, u); assert.ok(!s || s.subscription_status !== 'active' || ms(s.expiry_date) <= Date.now() + 2000, 'no access was granted');
  assert.deepEqual((await per(db, u)).map((o) => o.status), ['reversed']);
  await db.close();
});

// ---------------------------------------------------------------- deferred (early) voided notices
const pending = (db) => db.q(`select platform, purchase_token, order_id, kind, status, outcome, resolved_user from store_pending_events order by received_at`);

test('D1. a void that arrives BEFORE the purchase is verified is kept as pending, changes nothing for anyone, and when the purchase is verified it reverses only the order it names', async () => {
  const { db, fs, w, u, u2 } = await setup();
  const bystander = TOK(71); fs.g.sub(bystander, { account: u2, state: 'ACTIVE', expiry: Date.now() + 20 * DAY, order: O(71, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: bystander });
  const bystanderBefore = await row(db, u2);
  const t = TOK(70), e2 = Date.now() + 30 * DAY;
  // token 70 has an OLD order (1, refunded at Google) and a NEWER valid renewal (2). The app has not verified it yet.
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: e2, order: O(70, 2), autoRenew: true, price: { code: 'INR', units: 79 }, created: Date.now() + 5000 });
  fs.g.order(O(70, 1), { token: t, state: 'REFUNDED', total: { code: 'INR', units: 79 } });
  const out = await w.google('early-void', gvoid(t, O(70, 1), Date.now()));
  assert.equal(out, 'pending_verification');
  assert.deepEqual(await pending(db), [{ platform: GP, purchase_token: t, order_id: O(70, 1), kind: 'void', status: 'pending', outcome: null, resolved_user: null }]);
  assert.equal(await row(db, u), undefined, 'the notice granted nothing and attached to no account'); assert.equal((await row(db, u2)).version, bystanderBefore.version, 'an unrelated account is untouched');
  assert.equal((await db.q(`select count(*)::int n from store_periods where user_id=$1`, [u]))[0].n, 0);
  // duplicates of the same notice (new message id, or the same one) do not multiply it
  assert.equal(await w.google('early-void', gvoid(t, O(70, 1), Date.now())), 'duplicate'); assert.equal(await w.google('early-void-2', gvoid(t, O(70, 1), Date.now())), 'pending_verification');
  assert.equal((await pending(db)).length, 1);
  // the app verifies the purchase: the pending void is processed, the OLD order is reversed, and the NEWER valid order still grants access to its own expiry
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal(r.status, 200);
  assert.deepEqual((await per(db, u)).map((o) => [o.order_id.slice(-1), o.status, o.reversal_kind]), [['1', 'reversed', 'void'], ['2', 'valid', null]]);
  const s = await row(db, u); assert.equal(s.subscription_status, 'active'); assert.ok(Math.abs(ms(s.expiry_date) - e2) < 2000, 'the newer order\'s expiry is intact');
  assert.deepEqual((await pending(db)).map((p) => [p.status, p.resolved_user]), [['resolved', u]]);
  // idempotent: verifying again (Restore Purchases) or re-delivering changes nothing more
  const before = await row(db, u), mails = w.sent.length; await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  const again = await row(db, u); assert.equal(ms(again.expiry_date), ms(before.expiry_date)); assert.equal(again.subscription_status, 'active'); assert.equal(w.sent.length, mails, 'no email'); assert.equal((await per(db, u)).length, 2, 'no new order');
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='store_reversal_before_purchase'`))[0].n, 1, 'recorded as reversed exactly once');
  assert.equal(w.sent.filter((x) => x.kind === 'reversal' && x.userId === u).length, 0, 'the old order was never granted here, so there is no "access reversed" email');
  await db.close();
});

test('D2. an early void for the ONLY order means the purchase is never granted when it is finally verified', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(80);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(80, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  fs.g.order(O(80, 1), { state: 'REFUNDED' });
  assert.equal(await w.google('early', gvoid(t, O(80, 1), Date.now())), 'pending_verification');
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  const s = await row(db, u); assert.ok(!s || ms(s.expiry_date) <= Date.now() + 2000 || s.subscription_status !== 'active', 'no access');
  assert.deepEqual((await per(db, u)).map((o) => o.status), ['reversed']);
  assert.equal(w.sent.filter((x) => x.kind === 'success').length, 0, 'no purchase email for a refunded purchase');
  await db.close();
});

test('D3. a pending notice the order contradicts is closed as rejected, reverses nothing and tells the administrators; a token-level revoke ends the token\'s access', async () => {
  const { db, fs, w, u, u2 } = await setup();
  const t = TOK(90);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(90, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  assert.equal(await w.google('early', gvoid(t, O(90, 1), Date.now())), 'pending_verification');           // Google's order is still PROCESSED
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal((await row(db, u)).subscription_status, 'active'); assert.deepEqual((await per(db, u)).map((o) => o.status), ['valid']);
  assert.deepEqual((await pending(db)).map((p) => [p.status, p.outcome]), [['rejected', 'rejected:order_not_refunded']]);
  assert.ok(w.alerts.some((a) => /notice was set aside/.test(a.subject)));
  // SUBSCRIPTION_REVOKED (type 12) names no order: kept pending, applied to the token's orders once verified
  const t2 = TOK(91);
  fs.g.sub(t2, { account: u2, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(91, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  assert.equal(await w.google('early-revoke', gmsg(t2, 12, Date.now())), 'pending_verification');
  assert.equal((await pending(db)).find((p) => p.purchase_token === t2).kind, 'revoke');
  await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: t2 });
  const s2 = await row(db, u2); assert.ok(!s2 || s2.subscription_status !== 'active' || ms(s2.expiry_date) <= Date.now() + 2000, 'revoked token: no access');
  assert.equal((await pending(db)).find((p) => p.purchase_token === t2).status, 'resolved');
  await db.close();
});

test('D4. a pending notice cannot be consumed by the wrong account: only the verified owner of the token triggers it', async () => {
  const { db, fs, w, u, u2 } = await setup();
  const t = TOK(100);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(100, 1), autoRenew: true, price: { code: 'INR', units: 79 } });
  fs.g.order(O(100, 1), { state: 'REFUNDED' });
  await w.google('early', gvoid(t, O(100, 1), Date.now()));
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: t })).status, 403);               // another account tries the token
  assert.deepEqual((await pending(db)).map((p) => p.status), ['pending'], 'still waiting for the real owner');
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.deepEqual((await pending(db)).map((p) => [p.status, p.resolved_user]), [['resolved', u]]);
  await db.close();
});

test('D5. a notice that stays unresolved is reported: administrators are alerted once after 24 hours, and the admin report lists it', async () => {
  const { db, fs, w } = await setup();
  const t = TOK(110);
  await w.google('early', gvoid(t, O(110, 1), Date.now()));
  assert.equal(await w.flow.alertOverduePending(w.deps), 0, 'not overdue yet'); assert.equal(w.alerts.length, 0);
  await db.q(`update store_pending_events set received_at = now() - interval '25 hours'`);
  assert.equal(await w.flow.alertOverduePending(w.deps), 1);
  assert.equal(w.alerts.length, 1); assert.match(w.alerts[0].text, new RegExp(O(110, 1).replace(/\./g, '\\.')));
  assert.equal(await w.flow.alertOverduePending(w.deps), 0, 'told once, not every time');
  await w.google('another-message', gmsg(TOK(111), 2, Date.now()));                                         // any later Google notification also runs the check without repeating it
  assert.equal(w.alerts.length, 1);
  const rep = await w.deps.rpc('ccu_store_report', {});
  assert.equal(rep.pending_notices.length, 1); assert.equal(rep.pending_notices[0].alerted, true); assert.equal(rep.pending_notices[0].order_id, O(110, 1));
  await db.close();
});

test('G8. Google\'s real order-id shapes: the signup order "GPA.xxxx-xxxx-xxxx-xxxxx" and renewal orders "…..0", "…..1" are separate orders, each priced by its own orders.get, and a void names exactly one of them', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(80), SIGNUP = 'GPA.3345-4545-3433-12345', R0 = SIGNUP + '..0', R1 = SIGNUP + '..1';
  assert.equal(encodeURIComponent(R0), R0, 'the id is sent in the orders.get path unchanged (dots are not escaped, and it is not a ".." path segment)');
  const t0 = Date.now() - 62 * DAY;
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: t0 + 30 * DAY + 2 * DAY, order: SIGNUP, autoRenew: true, price: { code: 'INR', units: 79 }, start: t0, created: t0 });
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t })).status, 200);
  // first renewal: a different amount (tax, offer end), created a month after signup; the subscription's startTime is still the signup time
  fs.g.sub(t, { expiry: t0 + 60 * DAY, order: R0, price: { code: 'INR', units: 93, nanos: 220000000 }, created: t0 + 30 * DAY });
  await w.google('renew-0', gmsg(t, 2, t0 + 30 * DAY));
  fs.g.sub(t, { expiry: Date.now() + 28 * DAY, order: R1, price: { code: 'INR', units: 93, nanos: 220000000 }, created: t0 + 60 * DAY });
  await w.google('renew-1', gmsg(t, 2, t0 + 60 * DAY));
  const rows = await db.q(`select order_id, status, price_micros::text pm, price_source, purchased_at from store_periods where user_id=$1 order by purchased_at`, [u]);
  assert.deepEqual(rows.map((r) => [r.order_id, r.status, r.pm, r.price_source]), [[SIGNUP, 'valid', '79000000', 'google_order'], [R0, 'valid', '93220000', 'google_order'], [R1, 'valid', '93220000', 'google_order']]);
  assert.equal(new Date(rows[1].purchased_at).getTime(), t0 + 30 * DAY, 'a renewal is dated by ITS order (orders.get createTime), not by the subscription\'s startTime');
  assert.equal(new Date(rows[2].purchased_at).getTime(), t0 + 60 * DAY);
  // Google refunds the first renewal only: that order is reversed, the signup order and the latest renewal stay valid, access continues
  fs.g.order(R0, { state: 'REFUNDED', token: t });
  assert.match(await w.google('void-r0', gvoid(t, R0, Date.now())), /voided:reversed/);
  assert.deepEqual((await db.q(`select order_id, status from store_periods where user_id=$1 order by purchased_at`, [u])).map((r) => [r.order_id, r.status]), [[SIGNUP, 'valid'], [R0, 'reversed'], [R1, 'valid']]);
  assert.equal((await row(db, u)).subscription_status, 'active');
  await db.close();
});
