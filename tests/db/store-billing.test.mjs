// Google Play and App Store billing, on a REAL PostgreSQL, driving supabase/functions/_shared/storeflow.mjs (the code the four store Edge Functions run) against fake Google
// and Apple servers. What these prove: auto-renew state, per-order reversal, the store's own expiry / price / currency, duplicate and out-of-order handling, ownership.
// What they do NOT prove: that Google or Apple behave as the fakes do. That needs real sandbox purchases (see supabase/README-access.md, "Live integration limits").
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
import { fakeStores, wireStore } from './support.mjs';
after(stopServer);

const DAY = 864e5, HOUR = 36e5;
const TOK = (n) => 'gp_token_' + String(n).padStart(24, '0');                       // a realistic-length purchase token
const GP = 'google_play';

async function setup() {
  const db = await freshDb(); const fs = fakeStores(); const w = wireStore(db, fs);
  const u = await db.user(), u2 = await db.user();
  return { db, fs, w, u, u2 };
}
const row = async (db, u, platform) => (await db.q(`select * from user_subscriptions where user_id=$1 and platform=$2`, [u, platform]))[0];
const orders = (db, u, platform) => db.q(`select order_id, status, reversal_kind, period_end, price_micros, currency from store_periods where user_id=$1 and platform=$2 order by purchased_at, order_id`, [u, platform]);
const ms = (d) => new Date(d).getTime();
const near = (a, b, tol = 2000) => assert.ok(Math.abs(a - b) <= tol, `${new Date(a).toISOString()} is not within ${tol}ms of ${new Date(b).toISOString()}`);
const gmsg = (token, notificationType, at) => ({ version: '1.0', packageName: 'com.ccu.app', eventTimeMillis: String(at), subscriptionNotification: { version: '1.0', notificationType, purchaseToken: token, subscriptionId: 'ccu_monthly' } });
const gvoid = (token, orderId, at, refundType = 1) => ({ version: '1.0', packageName: 'com.ccu.app', eventTimeMillis: String(at), voidedPurchaseNotification: { purchaseToken: token, orderId, productType: 1, refundType } });
const info = (tx) => ({ transactionId: tx.transactionId, originalTransactionId: tx.originalTransactionId });

test('1. Google: the store reports auto-renew OFF while access remains: state follows the store, expiry stays the store\'s, and a stale notice cannot switch it back on', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(1), exp = Date.now() + 20 * DAY;
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: exp, order: 'GPA.1111-2222-3333-44444', autoRenew: true, price: { code: 'INR', units: 79 } });
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t })).status, 200);
  let r = await row(db, u, GP);
  assert.equal(r.auto_renew_status, true); assert.equal(r.subscription_status, 'active'); near(ms(r.expiry_date), exp);
  // the person turns auto-renew off in Play: state CANCELED, still paid until the same expiry
  fs.g.sub(t, { state: 'CANCELED', autoRenew: false });
  const at = Date.now() + 1000;
  await w.google('m-cancel', gmsg(t, 3, at));
  r = await row(db, u, GP);
  assert.equal(r.auto_renew_status, false, 'auto-renew is off'); assert.equal(r.subscription_status, 'active', 'access continues'); near(ms(r.expiry_date), exp); assert.equal(r.mandate_status, 'cancelled');
  // a delayed, OLDER notification is processed afterwards while the API (a stale read) still says ACTIVE + autoRenew
  fs.g.sub(t, { state: 'ACTIVE', autoRenew: true });
  const out = await w.google('m-old', gmsg(t, 2, at - 60000));
  assert.match(out, /stale/); r = await row(db, u, GP);
  assert.equal(r.auto_renew_status, false, 'an older event does not re-enable auto-renew'); near(ms(r.expiry_date), exp);
  await db.close();
});

test('2. Apple: auto-renew OFF (DID_CHANGE_RENEWAL_STATUS) keeps access and the store expiry, and records that it is off', async () => {
  const { db, fs, w, u } = await setup();
  const exp = Date.now() + 25 * DAY;
  const tx = fs.a.tx('2000000100000001', { account: u, expiry: exp, purchased: Date.now() - 5 * DAY, price: 79000, currency: 'INR' }); fs.a.renewal(tx.originalTransactionId, { autoRenew: true });
  assert.equal((await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: tx.transactionId })).status, 200);
  assert.equal((await row(db, u, 'apple')).auto_renew_status, true);
  fs.a.renewal(tx.originalTransactionId, { autoRenew: false });
  await w.apple('apple-uuid-1', 'DID_CHANGE_RENEWAL_STATUS', info(tx), Date.now() + 1000);
  const r = await row(db, u, 'apple');
  assert.equal(r.auto_renew_status, false); assert.equal(r.subscription_status, 'active'); near(ms(r.expiry_date), exp); assert.equal(r.mandate_status, 'cancelled');
  await db.close();
});

test('3. cancellation while access remains, then renewal after cancellation: the renewal order extends to the STORE\'s new expiry and turns auto-renew back on', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(3), e1 = Date.now() + 2 * DAY;
  fs.g.sub(t, { account: u, state: 'CANCELED', expiry: e1, order: 'GPA.3333-0000-0000-00001', autoRenew: false, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  let r = await row(db, u, GP); assert.equal(r.subscription_status, 'active', 'cancelled but still inside the paid period'); assert.equal(r.auto_renew_status, false);
  // the person resubscribes through the same token: a new order, the store's new expiry (35 days: NOT a calendar month), auto-renew on
  const e2 = e1 + 35 * DAY;
  fs.g.sub(t, { state: 'ACTIVE', expiry: e2, order: 'GPA.3333-0000-0000-00002', autoRenew: true });
  await w.google('m-restart', gmsg(t, 7, Date.now() + 5000));
  r = await row(db, u, GP);
  assert.equal(r.auto_renew_status, true); assert.equal(r.subscription_status, 'active'); near(ms(r.expiry_date), e2);
  assert.equal((await orders(db, u, GP)).length, 2);
  await db.close();
});

test('4. the store\'s own expiry is used as it is: no 30-day rule, no calendar-month rule, no website price', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(4), exp = Date.UTC(2031, 0, 31, 12, 0, 0) + 123;                        // a date no month rule would produce
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: exp, order: 'GPA.4444-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  assert.equal(ms((await row(db, u, GP)).expiry_date), exp);
  const tx = (await db.q(`select amount_paise, store_price_micros, store_currency from payment_transactions where gateway='google_play'`))[0];
  assert.equal(tx.store_price_micros, '79000000'); assert.equal(tx.store_currency, 'INR'); assert.equal(tx.amount_paise, 7900, 'INR 79.00 = 7,900 paise: the store\'s price, never the website\'s 58,000');
  await db.close();
});

test('5. incorrect store amount or currency: the store\'s own figure is recorded (never 580 rupees); an impossible figure grants nothing', async () => {
  const { db, fs, w, u, u2 } = await setup();
  // a foreign-currency price is kept as that currency, not converted and not replaced by the website price
  const a = TOK(51); fs.g.sub(a, { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: 'GPA.5100-0000-0000-00001', autoRenew: true, price: { code: 'GBP', units: 3, nanos: 990000000 } });
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: a })).status, 200);
  const t = (await db.q(`select amount_paise, store_price_micros, store_currency from payment_transactions where gateway='google_play' and user_id=$1`, [u]))[0];
  assert.equal(t.store_price_micros, '3990000'); assert.equal(t.store_currency, 'GBP'); assert.equal(t.amount_paise, 0, 'no rupee amount is invented for a GBP purchase');
  assert.match(w.sent.find((x) => x.userId === u && x.kind === 'success').amountText, /^GBP 3\.99$/);
  // Google gives no verifiable order total (orders.get has none, or it is unreadable): the price stays NULL, the order is flagged for reconciliation, and access still follows the store's subscription state
  const b = TOK(52); fs.g.sub(b, { account: u2, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: 'GPA.5200-0000-0000-00001', autoRenew: true, price: null });
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: b })).status, 200);
  const n = (await db.q(`select store_price_micros, store_currency, amount_paise from payment_transactions where gateway='google_play' and user_id=$1`, [u2]))[0];
  assert.equal(n.store_price_micros, null); assert.equal(n.store_currency, null); assert.equal(n.amount_paise, 0);
  assert.deepEqual((await db.q(`select price_source, reconcile_required, reconcile_reason from store_periods where user_id=$1`, [u2]))[0], { price_source: 'unverified', reconcile_required: true, reconcile_reason: 'google_order_not_found' });
  // an impossible order total (malformed currency, negative amount, no currency): never recorded, never guessed; the order is flagged and access is unchanged
  for (const [i, bad] of [{ code: 'rupees', units: 79 }, { code: 'INR', units: -5 }, { code: '', units: 79 }].entries()) {
    const x = await db.user(), tok = TOK(60 + i);
    fs.g.sub(tok, { account: x, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: 'GPA.6000-0000-0000-0000' + i, autoRenew: true, price: bad });
    const r = await w.flow.verifyGooglePurchase(w.deps, { userId: x, token: tok });
    assert.equal(r.status, 200, 'access follows the subscription state: ' + JSON.stringify(bad)); assert.equal(r.body.reconcile, 'order_total_missing_or_invalid');
    const o = (await orders(db, x, GP))[0]; assert.equal(o.price_micros, null); assert.equal(o.currency, null);
    assert.deepEqual((await db.q(`select reconcile_required, reconcile_reason from store_periods where user_id=$1`, [x]))[0], { reconcile_required: true, reconcile_reason: 'order_total_missing_or_invalid' });
  }
  const ver = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: fs.a.tx('2000000500000099', { account: u, expiry: Date.now() + 20 * DAY, price: 4990, currency: 'usd' }).transactionId });
  assert.equal(ver.status, 409); assert.equal(ver.body.error, 'invalid_store_price');
  assert.ok(w.alerts.some((a) => /invalid price/.test(a.subject)), 'an administrator is told');
  // Apple: price comes in milli-units
  const tx = fs.a.tx('2000000500000001', { account: u, expiry: Date.now() + 20 * DAY, purchased: Date.now(), price: 4990, currency: 'USD' }); fs.a.renewal(tx.originalTransactionId, { autoRenew: true });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: tx.transactionId });
  const ap = (await db.q(`select store_price_micros, store_currency, amount_paise from payment_transactions where gateway='apple'`))[0];
  assert.equal(ap.store_price_micros, '4990000'); assert.equal(ap.store_currency, 'USD'); assert.equal(ap.amount_paise, 0);
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where gateway in ('google_play','apple') and amount_paise = 58000`))[0].n, 0, 'nothing was recorded at the website price');
  await db.close();
});

test('6. duplicate notifications: the same message, or the same facts under a new message id, change nothing and send nothing twice', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(6), e1 = Date.now() + 10 * DAY, e2 = e1 + 30 * DAY;
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: e1, order: 'GPA.6600-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  fs.g.sub(t, { expiry: e2, order: 'GPA.6600-0000-0000-00002' });
  const msg = gmsg(t, 2, Date.now() + 1000);
  assert.match(await w.google('same-id', msg), /payment_captured/);
  assert.equal(await w.google('same-id', msg), 'duplicate', 'the same Pub/Sub message again');
  assert.match(await w.google('other-id', msg), /payment_captured|stale/, 'the same facts under another message id');
  assert.equal((await orders(db, u, GP)).length, 2, 'two orders, once each');
  assert.equal(w.sent.filter((x) => x.kind === 'success').length, 2, 'one email per order, none for the duplicates');
  // a voided order delivered twice (two message ids): reversed once, one email
  fs.g.order('GPA.6600-0000-0000-00001', { state: 'REFUNDED' });
  await w.google('v1', gvoid(t, 'GPA.6600-0000-0000-00001', Date.now() + 2000));
  await w.google('v2', gvoid(t, 'GPA.6600-0000-0000-00001', Date.now() + 2000));
  assert.equal(w.sent.filter((x) => x.kind === 'reversal').length, 1, 'one reversal email');
  assert.equal((await orders(db, u, GP)).filter((o) => o.status === 'reversed').length, 1);
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='store_reversal'`))[0].n, 1, 'the reversal was applied once');
  // Apple: the same notification uuid twice, and a different uuid for the same refund
  const a1 = fs.a.tx('2000000600000001', { account: u, expiry: Date.now() + 5 * DAY, purchased: Date.now() - 25 * DAY, price: 79000, currency: 'INR' }); fs.a.renewal(a1.originalTransactionId, { autoRenew: true });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: a1.transactionId });
  const a2 = fs.a.tx('2000000600000002', { original: a1.originalTransactionId, account: u, expiry: Date.now() + 35 * DAY, purchased: Date.now() - DAY, price: 79000, currency: 'INR' });
  await w.apple('ap-r1', 'DID_RENEW', info(a2), Date.now());
  fs.a.txs[a1.transactionId].revocationDate = Date.now() + 1000; fs.a.txs[a1.transactionId].revocationReason = 0;
  const before = w.sent.filter((x) => x.kind === 'reversal').length;
  await w.apple('ap-f1', 'REFUND', info(a1), Date.now() + 1000);
  assert.equal(await w.apple('ap-f1', 'REFUND', info(a1), Date.now() + 1000), 'duplicate');
  await w.apple('ap-f2', 'REFUND', info(a1), Date.now() + 1000);
  assert.equal(w.sent.filter((x) => x.kind === 'reversal').length - before, 1, 'Apple refund: one reversal, one email');
  await db.close();
});

test('7. out-of-order notifications: an older event never changes a newer state (renewal, then a delayed older event)', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(7), e1 = Date.now() + 5 * DAY, e2 = e1 + 30 * DAY, base = Date.now();
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: e1, order: 'GPA.7700-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  // event B (newer) is processed first: the renewal
  fs.g.sub(t, { expiry: e2, order: 'GPA.7700-0000-0000-00002' });
  await w.google('B', gmsg(t, 2, base + 20000));
  near(ms((await row(db, u, GP)).expiry_date), e2);
  // event A (older, a delayed "renewal pending"-era read): the store read it returns is the OLD state
  fs.g.sub(t, { expiry: e1, order: 'GPA.7700-0000-0000-00001' });
  assert.match(await w.google('A', gmsg(t, 4, base + 10000)), /stale/);
  const r = await row(db, u, GP); near(ms(r.expiry_date), e2); assert.equal(r.subscription_status, 'active');
  // Apple: a DID_RENEW at 20s, then a delayed DID_CHANGE_RENEWAL_STATUS(on) from 10s whose read is stale
  const a1 = fs.a.tx('2000000700000001', { account: u, expiry: Date.now() + 5 * DAY, purchased: Date.now() - 25 * DAY, price: 79000, currency: 'INR' }); fs.a.renewal(a1.originalTransactionId, { autoRenew: false });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: a1.transactionId });
  const a2 = fs.a.tx('2000000700000002', { original: a1.originalTransactionId, account: u, expiry: Date.now() + 35 * DAY, purchased: Date.now(), price: 79000, currency: 'INR' }); fs.a.renewal(a1.originalTransactionId, { autoRenew: false });
  await w.apple('ap-new', 'DID_RENEW', info(a2), base + 50000);
  fs.a.renewal(a1.originalTransactionId, { autoRenew: true });                    // the stale read says auto-renew is on
  assert.match(await w.apple('ap-old', 'DID_CHANGE_RENEWAL_STATUS', info(a1), base + 40000), /stale/);
  assert.equal((await row(db, u, 'apple')).auto_renew_status, false, 'the newer state (off) stands');
  await db.close();
});

test('8. Google: a voided OLDER purchase reverses only that order; the newer valid order keeps the access and the expiry', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(8), e1 = Date.now() + 1 * DAY, e2 = Date.now() + 30 * DAY;
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: e1, order: 'GPA.8800-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  fs.g.sub(t, { expiry: e2, order: 'GPA.8800-0000-0000-00002', price: { code: 'INR', units: 79 }, created: Date.now() + 500 });
  await w.google('renew', gmsg(t, 2, Date.now() + 1000));
  fs.g.order('GPA.8800-0000-0000-00001', { state: 'REFUNDED' });
  await w.google('void', gvoid(t, 'GPA.8800-0000-0000-00001', Date.now() + 2000));
  const os = await orders(db, u, GP);
  assert.deepEqual(os.map((o) => [o.order_id.slice(-1), o.status, o.reversal_kind]), [['1', 'reversed', 'void'], ['2', 'valid', null]]);
  const r = await row(db, u, GP); assert.equal(r.subscription_status, 'active'); near(ms(r.expiry_date), e2, 2000);
  const tx = await db.q(`select transaction_id, payment_status from payment_transactions where gateway='google_play' order by transaction_id`);
  assert.deepEqual(tx.map((x) => x.payment_status), ['refunded', 'captured']);
  // a void for an order we have never seen (the notice arrived before the renewal was processed) is stored reversed: the renewal can then never grant access
  fs.g.order('GPA.8800-0000-0000-00003', { token: t, state: 'REFUNDED', total: { code: 'INR', units: 79 } });
  await w.google('void-early', gvoid(t, 'GPA.8800-0000-0000-00003', Date.now() + 3000));
  assert.equal((await orders(db, u, GP)).find((o) => o.order_id.endsWith('3')).status, 'reversed');
  fs.g.sub(t, { expiry: e2 + 30 * DAY, order: 'GPA.8800-0000-0000-00003' });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  near(ms((await row(db, u, GP)).expiry_date), e2, 2000);                                       // the voided order granted nothing
  // revoking the NEWER (only valid) order ends the access, and says refunded/revoked
  fs.g.order('GPA.8800-0000-0000-00002', { state: 'REFUNDED' });
  await w.google('void-2', gvoid(t, 'GPA.8800-0000-0000-00002', Date.now() + 4000));
  const end = await row(db, u, GP); assert.ok(ms(end.expiry_date) <= Date.now() + 2000); assert.ok(['refunded', 'revoked'].includes(end.subscription_status)); assert.equal(end.auto_renew_status, false);
  await db.close();
});

test('9. Google: SUBSCRIPTION_REVOKED names the purchase token: it reverses that token\'s orders, then the account follows the store', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(9);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 20 * DAY, order: 'GPA.9900-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  fs.g.sub(t, { state: 'EXPIRED', expiry: Date.now() - 1000 });                              // what the store says after a revocation
  await w.google('revoked', gmsg(t, 12, Date.now() + 1000));
  const r = await row(db, u, GP); assert.ok(ms(r.expiry_date) <= Date.now() + 2000); assert.ok(['revoked', 'expired'].includes(r.subscription_status));
  assert.equal((await orders(db, u, GP))[0].status, 'reversed');
  await db.close();
});

test('10. Apple: a refund of an OLDER transaction reverses only it; refunding the newest falls back to the older valid period; a restored refund is valid again', async () => {
  const { db, fs, w, u } = await setup();
  const a1 = fs.a.tx('2000001000000001', { account: u, expiry: Date.now() + 10 * DAY, purchased: Date.now() - 20 * DAY, price: 79000, currency: 'INR' }); fs.a.renewal(a1.originalTransactionId, { autoRenew: true });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: a1.transactionId });
  const e2 = Date.now() + 40 * DAY;
  const a2 = fs.a.tx('2000001000000002', { original: a1.originalTransactionId, account: u, expiry: e2, purchased: Date.now() - 1 * DAY, price: 79000, currency: 'INR' });
  await w.apple('r2', 'DID_RENEW', info(a2), Date.now());
  // Apple refunds the OLD transaction
  const rev1 = Date.now() + 5000; fs.a.txs[a1.transactionId].revocationDate = rev1; fs.a.txs[a1.transactionId].revocationReason = 0;
  assert.match(await w.apple('f1', 'REFUND', info(a1), rev1), /reversed:reversed/);
  let os = await orders(db, u, 'apple'); assert.deepEqual(os.map((o) => o.status), ['reversed', 'valid']);
  let r = await row(db, u, 'apple'); assert.equal(r.subscription_status, 'active'); near(ms(r.expiry_date), e2);
  // an older refund event arriving again, or a REFUND_REVERSED that Apple later sends, restores it only if the event is newer
  delete fs.a.txs[a1.transactionId].revocationDate; delete fs.a.txs[a1.transactionId].revocationReason;
  assert.match(await w.apple('rr-old', 'REFUND_REVERSED', info(a1), rev1 - 1000), /restore_unchanged|restore_stale|payment_captured/);
  assert.equal((await orders(db, u, 'apple'))[0].status, 'reversed', 'a reversal-of-refund older than the refund changes nothing');
  assert.match(await w.apple('rr', 'REFUND_REVERSED', info(a1), rev1 + 60000), /restored/);
  assert.deepEqual((await orders(db, u, 'apple')).map((o) => o.status), ['valid', 'valid']);
  assert.equal((await db.q(`select payment_status from payment_transactions where transaction_id=$1`, [a1.transactionId]))[0].payment_status, 'captured');
  near(ms((await row(db, u, 'apple')).expiry_date), e2);
  // a late duplicate of the original refund event (older than the restoration) must not re-reverse it
  fs.a.txs[a1.transactionId].revocationDate = rev1; fs.a.txs[a1.transactionId].revocationReason = 0;
  await w.apple('f1-late', 'REFUND', info(a1), rev1);
  assert.equal((await orders(db, u, 'apple'))[0].status, 'valid', 'the old refund event is older than the restoration');
  // refunding the NEWEST transaction: access falls back to the older valid period (here still in the future) rather than ending
  const rev2 = Date.now() + 90000; fs.a.txs[a2.transactionId].revocationDate = rev2; fs.a.txs[a2.transactionId].revocationReason = 0;
  await w.apple('f2', 'REFUND', info(a2), rev2);
  r = await row(db, u, 'apple'); assert.ok(ms(r.expiry_date) < e2, 'the newest period no longer counts'); assert.ok(ms(r.expiry_date) > Date.now(), 'the older valid period still does');
  await db.close();
});

test('11. expired subscriptions: Google and Apple expiry end access once, with one email', async () => {
  const { db, fs, w, u, u2 } = await setup();
  const t = TOK(11);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 2 * HOUR, order: 'GPA.1100-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  w.setNow(Date.now() + 3 * HOUR);
  fs.g.sub(t, { state: 'EXPIRED', autoRenew: false });
  await w.google('exp1', gmsg(t, 13, Date.now() + 3 * HOUR));
  await w.google('exp2', gmsg(t, 13, Date.now() + 3 * HOUR + 1000));
  const r = await row(db, u, GP); assert.equal(r.subscription_status, 'expired'); assert.equal(r.auto_renew_status, false);
  assert.equal(w.sent.filter((x) => x.userId === u && x.kind === 'expiry').length, 1, 'one expiry email');
  const a1 = fs.a.tx('2000001100000001', { account: u2, expiry: Date.now() + HOUR, purchased: Date.now() - 29 * DAY, price: 79000, currency: 'INR' }); fs.a.renewal(a1.originalTransactionId, { autoRenew: true });
  w.setNow(null); await w.flow.verifyApplePurchase(w.deps, { userId: u2, transactionId: a1.transactionId });
  w.setNow(Date.now() + 2 * HOUR); fs.a.renewal(a1.originalTransactionId, { autoRenew: false });
  await w.apple('ap-exp', 'EXPIRED', info(a1), Date.now() + 2 * HOUR);
  assert.equal((await row(db, u2, 'apple')).subscription_status, 'expired');
  await db.close();
});

test('12. ownership: another account cannot claim a purchase, and an order cannot move between accounts', async () => {
  const { db, fs, w, u, u2 } = await setup();
  const t = TOK(12);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 20 * DAY, order: 'GPA.1200-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  // the token is bound (obfuscatedAccountId) to u: u2 cannot verify it
  assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: t })).status, 403);
  assert.equal(await row(db, u2, GP), undefined);
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  // even if the store data were wrong (bound to u2), the database refuses a token already recorded for u
  fs.g.sub(t, { account: u2 });
  const r = await w.flow.verifyGooglePurchase(w.deps, { userId: u2, token: t });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'purchase_belongs_to_another_account');
  assert.equal((await orders(db, u2, GP)).length, 0); assert.equal((await orders(db, u, GP)).length, 1);
  // Apple: appAccountToken must be this account
  const a1 = fs.a.tx('2000001200000001', { account: u, expiry: Date.now() + 20 * DAY, purchased: Date.now(), price: 79000, currency: 'INR' }); fs.a.renewal(a1.originalTransactionId, { autoRenew: true });
  assert.equal((await w.flow.verifyApplePurchase(w.deps, { userId: u2, transactionId: a1.transactionId })).status, 403);
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: a1.transactionId });
  fs.a.tx(a1.transactionId, { account: u2 });
  const r2 = await w.flow.verifyApplePurchase(w.deps, { userId: u2, transactionId: a1.transactionId });
  assert.equal(r2.status, 409); assert.equal(r2.body.error, 'purchase_belongs_to_another_account');
  // a notification for a token nobody has verified is not applied to anyone
  assert.equal(await w.google('unk', gmsg(TOK(99), 2, Date.now())), 'unknown_purchase');
  await db.close();
});

test('13. restoring an existing purchase changes nothing: no second order, no second email, same expiry', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(13), exp = Date.now() + 18 * DAY;
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: exp, order: 'GPA.1300-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  const v1 = (await row(db, u, GP)); const mails = w.sent.length;
  for (let i = 0; i < 3; i++) assert.equal((await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t })).status, 200);
  const v2 = await row(db, u, GP);
  assert.equal(ms(v2.expiry_date), ms(v1.expiry_date)); assert.equal((await orders(db, u, GP)).length, 1); assert.equal(w.sent.length, mails, 'no email on a restore');
  assert.equal((await db.q(`select count(*)::int n from payment_transactions where gateway='google_play'`))[0].n, 1);
  // a purchase refunded by the store is NOT granted again by Restore Purchases
  fs.g.order('GPA.1300-0000-0000-00001', { state: 'REFUNDED' });
  await w.google('void', gvoid(t, 'GPA.1300-0000-0000-00001', Date.now() + 1000));
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  const after_ = await row(db, u, GP); assert.ok(ms(after_.expiry_date) <= Date.now() + 2000, 'the voided order does not come back through a restore');
  await db.close();
});

test('14. a store that cannot be read is retried (nothing is recorded as done), and nothing is granted from a notification alone', async () => {
  const { db, fs, w, u } = await setup();
  const t = TOK(14);
  fs.g.sub(t, { account: u, state: 'ACTIVE', expiry: Date.now() + 20 * DAY, order: 'GPA.1400-0000-0000-00001', autoRenew: true, price: { code: 'INR', units: 79 } });
  await w.flow.verifyGooglePurchase(w.deps, { userId: u, token: t });
  const before = ms((await row(db, u, GP)).expiry_date);
  fs.g.readFailures = 1;
  await assert.rejects(() => w.google('flaky', gmsg(t, 2, Date.now() + 1000)), /store_read_failed/);
  assert.equal(ms((await row(db, u, GP)).expiry_date), before);
  fs.g.sub(t, { expiry: Date.now() + 50 * DAY, order: 'GPA.1400-0000-0000-00002' });
  assert.match(await w.google('flaky', gmsg(t, 2, Date.now() + 1000)), /payment_captured/, 'the retry of the SAME message is processed (the first attempt did not finish)');
  assert.equal((await orders(db, u, GP)).length, 2);
  await db.close();
});
