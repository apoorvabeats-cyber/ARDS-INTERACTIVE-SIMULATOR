// Shared test support: a fake Razorpay (it behaves like the documented REST API, with failure switches) and the wiring of payflow.mjs onto a real test database.
import * as flow from '../../supabase/functions/_shared/payflow.mjs';
import { gatewayEnvChecker, guardedProvider } from '../../supabase/functions/_shared/gatewayenv.mjs';

export const PRICE = 58000;
const sec = (ms) => Math.floor(ms / 1000);

/** A stand-in for api.razorpay.com. Holds the provider's side of the truth; tests change it to simulate what the provider does. */
export function fakeRazorpay() {
  const s = { mode: 'live', n: 0, payments: {}, refunds: {}, disputes: {}, subs: {}, invoices: {}, orders: {}, calls: [], cancelFailures: 0, createFailures: 0, readFailures: 0, notFoundStatus: 400 };
  const id = (p) => p + '_' + String(++s.n).padStart(8, '0');
  const res = (ok, status, data) => ({ ok, status, data });
  // Razorpay documents an unknown id as HTTP 400 BAD_REQUEST_ERROR "The id provided does not exist" (razorpay.com/docs/api: Fetch a Payment With ID, Create a Subscription). s.notFoundStatus = 404 simulates a 404 instead.
  const missing = () => res(false, s.notFoundStatus, { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist', source: 'business', step: 'payment_initiation', reason: 'input_validation_failed', metadata: {} } });
  const provider = {
    async get(path) {
      s.calls.push(['GET', path]);
      if (s.readFailures > 0) { s.readFailures--; return res(false, 502, { error: { description: 'down' } }); }
      const lst = path.match(/^\/payments\/([^/]+)\/refunds$/);
      if (lst) { if (!s.payments[lst[1]]) return missing(); const items = Object.values(s.refunds).filter((r) => r.payment_id === lst[1]); return res(true, 200, structuredClone({ entity: 'collection', count: items.length, items })); }
      const [, kind, key] = path.match(/^\/(\w+)\/([^/]+)$/) || [];
      const bag = { payments: s.payments, refunds: s.refunds, disputes: s.disputes, subscriptions: s.subs, invoices: s.invoices }[kind];
      return bag && bag[key] ? res(true, 200, structuredClone(bag[key])) : missing();
    },
    async post(path, body) {
      s.calls.push(['POST', path, body]);
      if (path === '/orders') {
        if (s.createFailures > 0) { s.createFailures--; return res(false, 500, { error: { description: 'boom' } }); }
        const o = { id: id('order'), amount: body.amount, currency: 'INR', status: 'created', notes: body.notes }; s.orders[o.id] = o; return res(true, 200, o);
      }
      if (path === '/subscriptions') {
        if (s.createFailures > 0) { s.createFailures--; return res(false, 500, { error: { description: 'boom' } }); }
        const x = { id: id('sub'), plan_id: body.plan_id, status: 'created', notes: body.notes, paid_count: 0, current_start: null, current_end: null }; s.subs[x.id] = x; return res(true, 200, x);
      }
      const m = path.match(/^\/subscriptions\/([^/]+)\/cancel$/);
      if (m) {
        const x = s.subs[m[1]]; if (!x) return missing();
        if (s.cancelFailures > 0) { s.cancelFailures--; return res(false, 502, { error: { description: 'gateway timeout' } }); }
        if (['cancelled', 'expired', 'completed'].includes(x.status)) return res(false, 400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Subscription is not cancellable in ' + x.status + ' status.', field: 'status' } });     // per Razorpay's documentation
        if (body.cancel_at_cycle_end === 1) {
          if (['created', 'authenticated'].includes(x.status)) return res(false, 400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Subscription cannot be cancelled since no billing cycle is going on' } });     // per Razorpay's documentation
          x.cancel_at_cycle_end = 1; return res(true, 200, structuredClone(x));                                                                       // stays 'active' until the cycle ends
        }
        x.status = 'cancelled'; return res(true, 200, structuredClone(x));
      }
      return res(false, 404, { error: { description: 'unknown path' } });
    },
  };
  /** The provider captures a payment (on an order, or as the charge of a subscription cycle). */
  s.capture = (o = {}) => {
    const p = { id: o.id || id('pay'), amount: o.amount ?? PRICE, currency: 'INR', status: 'captured', order_id: o.order_id ?? null, method: 'upi', amount_refunded: 0, notes: o.notes || {}, subscription_id: o.subscription_id ?? null };
    s.payments[p.id] = p; return p;
  };
  /** A subscription cycle is charged: the provider moves the subscription to its next cycle and captures the payment. */
  s.charge = (subId, o = {}) => {
    const x = s.subs[subId]; const start = o.start ?? (x.current_end ? x.current_end * 1000 : Date.now() - 5000); const end = o.end ?? addMonth(start);
    x.status = 'active'; x.paid_count++; x.current_start = sec(start); x.current_end = sec(end);
    const p = s.capture({ amount: o.amount ?? PRICE, order_id: id('order'), subscription_id: subId });
    // per Razorpay's published schemas: a subscription charge's payment carries invoice_id and created_at (Unix seconds); the invoice carries payment_id, subscription_id, billing_start, billing_end
    if (!o.noInvoice) { const inv = { id: id('inv'), entity: 'invoice', subscription_id: subId, payment_id: p.id, status: 'paid', billing_start: sec(start), billing_end: sec(end) }; (s.invoices ||= {})[inv.id] = inv; p.invoice_id = inv.id; }
    p.created_at = sec(o.paymentCreatedAt ?? start); if (o.noSubscriptionId) delete p.subscription_id;
    return p;
  };
  s.refund = (paymentId, o = {}) => {
    const p = s.payments[paymentId]; const amount = o.amount ?? p.amount; const r = { id: o.id || id('rfnd'), payment_id: paymentId, amount, currency: 'INR', status: o.status || 'processed', speed_processed: 'normal' };
    s.refunds[r.id] = r; if (r.status === 'processed') p.amount_refunded = Math.min(p.amount, (p.amount_refunded || 0) + amount); return r;
  };
  s.dispute = (paymentId, o = {}) => {
    const p = s.payments[paymentId]; const d = s.disputes[o.id] || { id: o.id || id('disp'), payment_id: paymentId, amount: o.amount ?? p.amount, currency: 'INR', amount_deducted: 0, reason_code: '1000', respond_by: sec(Date.now() + 7 * 864e5), status: 'open', phase: 'chargeback', created_at: sec(Date.now()) };
    Object.assign(d, { status: o.status || d.status, phase: o.phase || d.phase, amount_deducted: o.status === 'lost' ? (o.amount_deducted ?? d.amount) : d.amount_deducted }); s.disputes[d.id] = d; return d;
  };
  return { provider, state: s };
}
export function addMonth(ms) { const d = new Date(ms); const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate(); const last = new Date(Date.UTC(y, m + 2, 0)).getUTCDate(); return Date.UTC(y, m + 1, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()); }

/** Webhook bodies in the documented Razorpay shapes. */
let seq = 0;
const env = (event, payload) => ({ entity: 'event', account_id: 'acc_test', event, contains: Object.keys(payload), payload, created_at: sec(Date.now()) + (seq++ % 1) });
export const hook = {
  paymentCaptured: (p) => env('payment.captured', { payment: { entity: p } }),
  paymentFailed: (p) => env('payment.failed', { payment: { entity: { ...p, status: 'failed', error_description: 'declined' } } }),
  subscriptionCharged: (sub, p) => env('subscription.charged', { subscription: { entity: sub }, payment: { entity: p } }),
  subscription: (name, sub) => env('subscription.' + name, { subscription: { entity: sub } }),
  refund: (name, r, p) => env('refund.' + name, { refund: { entity: r }, payment: { entity: p } }),
  dispute: (name, d, p) => env('payment.dispute.' + name, { payment: { entity: p }, dispute: { entity: d } }),
};

/** payflow's dependencies, wired to a real database and the fake provider. */
export function wire(db, fp, extra = {}) {
  const sent = [], alerts = [];
  // Test/live isolation (D3), wired the way payio.ts wires it: the key mode is the fake Razorpay's own mode (fp.state.mode: 'live' by default, as a production database needs).
  const gatewayEnv = gatewayEnvChecker(db.rpc, () => fp.state.mode);
  const deps = {
    rpc: db.rpc, provider: guardedProvider(fp.provider, gatewayEnv), gatewayEnv, planRef: 'plan_TEST',
    notify: async (userId, kind, o) => { sent.push({ userId, kind, ...o }); },
    alertAdmins: async (subject, text) => { alerts.push({ subject, text }); },
    audit: async (actor, action, target, detail) => { await db.q(`insert into access_audit_log (actor, action, target, detail) values ($1,$2,$3,$4)`, [actor, action, target, JSON.stringify(detail || {})]); },
    events: {
      begin: (key, type) => flow.claimEvent(db.rpc, key, 'razorpay', type),
      async finish(key, outcome) { await db.q(`update payment_events set processed_at = now(), outcome = $2 where event_key = $1`, [key, outcome]); },
      async fail(key, why) { await db.q(`update payment_events set processed_at = null, outcome = $2 where event_key = $1`, [key, 'failed:' + why]); },
    },
    ...extra,
  };
  return { deps, sent, alerts, flow, webhook: (body, eventId) => flow.processWebhook(deps, { body, eventId: eventId || 'evt_' + Math.random().toString(36).slice(2) }) };
}

/** A complete website purchase the way the app does it: checkout -> provider captures -> verify. Returns { orderId, paymentId, result }. */
export async function buy(db, fp, w, userId, o = {}) {
  const co = await flow.beginCheckout(w.deps, { userId, email: 'x@example.com', mode: 'one_time', body: {} });
  if (co.status !== 200) return { checkout: co };
  const order = co.body.order_id;
  const pay = fp.state.capture({ order_id: order, amount: o.amount ?? PRICE, notes: { user_id: userId } });
  const result = await flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: order, kind: 'order', userId, actor: 'verify-payment' });
  return { orderId: order, paymentId: pay.id, result, checkout: co };
}
/** Moves a recorded payment into the past (a test cannot wait a month), then rebuilds the account from the ledger. */
export async function backdate(db, paymentId, days) {
  await db.q(`update payment_periods set captured_at = captured_at - ($2 || ' days')::interval where payment_id = $1`, [paymentId, String(days)]);
  await db.q(`update payment_transactions set captured_at = captured_at - ($2 || ' days')::interval where transaction_id = $1`, [paymentId, String(days)]);
  const u = (await db.q(`select user_id from payment_periods where payment_id=$1`, [paymentId]))[0].user_id;
  await db.rpc('ccu_admin_recalc', { p_user: u, p_admin: 'test@example.com', p_reason: 'test: time travel for the ledger' });
}
export const expiryOf = async (db, userId) => { const r = await db.q(`select expiry_date from user_subscriptions where user_id=$1 and platform='web'`, [userId]); return r[0]?.expiry_date ? new Date(r[0].expiry_date).getTime() : null; };
export const periods = (db, userId) => db.q(`select payment_id, status, reversal_status, reversed_paise, period_start, period_end from payment_periods where user_id=$1 order by captured_at, id`, [userId]);
export const MONTH_MS = 31 * 864e5;

let late = 0;
/** One more legitimate payment for the account, without the checkout guards (an abandoned/failed attempt the person later paid). Returns the provider's payment. */
export async function payLate(db, fp, w, userId, o = {}) {
  const orderId = 'order_late_' + (++late) + '_' + Math.random().toString(36).slice(2, 8);
  await db.q(`insert into payment_transactions (user_id, account_ref, gateway, order_id, amount_paise, payment_status, plan_id, purchase_reference, kind, failure_reason)
              values ($1,$1,'razorpay',$2,$3,'failed','CCU_MONTHLY',$2,'order','abandoned')`, [userId, orderId, PRICE]);
  const pay = fp.state.capture({ order_id: orderId, amount: PRICE, notes: { user_id: userId } });
  const r = await flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: orderId, kind: 'order', actor: 'gateway:razorpay' });
  if (o.days) await backdate(db, pay.id, o.days);
  return { pay, result: r };
}
export const near = (assert, a, b, ms = 60000) => assert.ok(Math.abs(a - b) <= ms, `${new Date(a).toISOString()} should be within ${ms}ms of ${new Date(b).toISOString()}`);

// ---------------------------------------------------------------------------------------------------------------- Google Play and App Store (fakes shaped like their server APIs)
import * as storeflow from '../../supabase/functions/_shared/storeflow.mjs';
export { storeflow };
const clone = (x) => structuredClone(x);

/**
 * Stand-ins for the Play Developer API (purchases.subscriptionsv2.get) and the App Store Server API. They hold the STORE's side of the truth and the tests change it,
 * exactly as the store would. A fake can only be as right as its reading of the documentation: these are not evidence that Google or Apple behave this way.
 */
export function fakeStores() {
  const g = { tokens: {}, orders: {}, acks: [], reads: 0, readFailures: 0, orderReads: 0, orderFailures: 0 }, a = { txs: {}, renewals: {}, reads: 0, readFailures: 0 };
  const google = {
    async subscription(token) {
      g.reads++;
      if (g.readFailures > 0) { g.readFailures--; return { ok: false, status: 502, data: null }; }
      return g.tokens[token] ? { ok: true, status: 200, data: clone(g.tokens[token]) } : { ok: false, status: 404, data: null };
    },
    async order(orderId) {
      g.orderReads++;
      if (g.orderFailures > 0) { g.orderFailures--; return { ok: false, status: 503, data: null }; }
      return g.orders[orderId] ? { ok: true, status: 200, data: clone(g.orders[orderId]) } : { ok: false, status: 404, data: null };
    },
    async acknowledge(product, token) { g.acks.push([product, token]); if (g.tokens[token]) g.tokens[token].acknowledgementState = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'; return true; },
  };
  const apple = {
    async current(id) {
      a.reads++;
      if (a.readFailures > 0) { a.readFailures--; return null; }
      const tx = a.txs[id]; if (!tx) return null;
      const latest = Object.values(a.txs).filter((x) => x.originalTransactionId === tx.originalTransactionId).sort((x, y) => y.purchaseDate - x.purchaseDate)[0];
      return { tx: clone(latest), renewal: a.renewals[tx.originalTransactionId] ? clone(a.renewals[tx.originalTransactionId]) : null, originalId: tx.originalTransactionId };
    },
    async transaction(id) { a.reads++; return a.txs[id] ? clone(a.txs[id]) : null; },
  };
  /** A Google subscription purchase token. state: ACTIVE | CANCELED | IN_GRACE_PERIOD | ON_HOLD | EXPIRED. price: {code, units, nanos} or null (not reported). */
  g.sub = (token, o = {}) => {
    const t = g.tokens[token] || { kind: 'androidpublisher#subscriptionPurchaseV2', startTime: new Date(o.start ?? Date.now()).toISOString(), acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING', externalAccountIdentifiers: { obfuscatedExternalAccountId: o.account }, subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: 'ccu_monthly', autoRenewingPlan: {} }] };
    const li = t.lineItems[0];
    if (o.account !== undefined) t.externalAccountIdentifiers.obfuscatedExternalAccountId = o.account;
    if (o.state) t.subscriptionState = 'SUBSCRIPTION_STATE_' + o.state;
    if (o.expiry !== undefined) li.expiryTime = new Date(o.expiry).toISOString();
    if (o.order) { li.latestSuccessfulOrderId = o.order; t.latestOrderId = o.order; }
    if (o.autoRenew !== undefined) li.autoRenewingPlan.autoRenewEnabled = o.autoRenew;
    if ('price' in o) { if (o.price === null) delete li.autoRenewingPlan.recurringPrice; else li.autoRenewingPlan.recurringPrice = { currencyCode: o.price.code, units: String(o.price.units), nanos: o.price.nanos ?? 0 }; }
    if (o.listPrice) li.autoRenewingPlan.recurringPrice = { currencyCode: o.listPrice.code, units: String(o.listPrice.units), nanos: o.listPrice.nanos ?? 0 };      // the plan's CURRENT list price: not what any order paid
    if (o.basePlan) li.offerDetails = { basePlanId: o.basePlan, offerTags: [] };
    if (o.testPurchase) t.testPurchase = {};
    if (o.cancelContext) t.canceledStateContext = { userInitiatedCancellation: { cancelTime: new Date().toISOString() } };
    g.tokens[token] = t;
    if (('price' in o) && o.price && li.latestSuccessfulOrderId && !('noOrder' in o)) g.order(li.latestSuccessfulOrderId, { token, total: o.price, created: o.created ?? o.start });          // the order that carries the price actually paid
    return t;
  };
  /** A Google order as orders.get returns it. total: {code, units, nanos}. state: PROCESSED | PARTIALLY_REFUNDED | REFUNDED | PENDING_REFUND | CANCELED | PENDING. */
  g.order = (orderId, o = {}) => {
    const prev = g.orders[orderId] || {};
    const t = { orderId, purchaseToken: o.token ?? prev.purchaseToken, state: o.state ?? prev.state ?? 'PROCESSED', createTime: new Date(o.created ?? (prev.createTime ? Date.parse(prev.createTime) : Date.now())).toISOString(), lastEventTime: new Date().toISOString() };
    if ('total' in o) { if (o.total) { t.total = { currencyCode: o.total.code, units: String(o.total.units), nanos: o.total.nanos ?? 0 }; t.tax = { currencyCode: o.total.code, units: '0', nanos: 0 }; } } else if (prev.total) { t.total = prev.total; t.tax = prev.tax; }
    g.orders[orderId] = t; return t;
  };
  /** An Apple transaction. All transactions with the same originalTransactionId are one subscription. */
  a.tx = (id, o = {}) => {
    const t = { transactionId: id, originalTransactionId: o.original ?? id, productId: 'ccu_monthly', purchaseDate: o.purchased ?? Date.now(), expiresDate: o.expiry, appAccountToken: o.account, environment: o.environment ?? 'Production', ...(o.price !== undefined ? { price: o.price, currency: o.currency } : {}) };
    if (o.revoked) { t.revocationDate = o.revoked; t.revocationReason = o.reason ?? 0; }
    const prev = a.txs[id]; for (const k of Object.keys(t)) if (t[k] === undefined) delete t[k];
    if (prev) { for (const k of ['purchaseDate', 'expiresDate', 'originalTransactionId']) if (!(k === 'purchaseDate' ? 'purchased' in o : k === 'expiresDate' ? 'expiry' in o : 'original' in o)) delete t[k]; }   // an update changes only what it names
    a.txs[id] = { ...(prev || {}), ...t }; return a.txs[id];
  };
  a.renewal = (original, o = {}) => { a.renewals[original] = { originalTransactionId: original, autoRenewStatus: o.autoRenew ? 1 : 0, ...(o.grace ? { gracePeriodExpiresDate: o.grace } : {}), ...(o.retry ? { isInBillingRetryPeriod: true } : {}) }; return a.renewals[original]; };
  return { google, apple, g, a };
}

/** storeflow's dependencies, wired to a real database and the fake stores. setNow(ms) controls the clock. */
export function wireStore(db, fs, extra = {}) {
  const sent = [], alerts = []; let clock = null;
  const deps = {
    rpc: db.rpc, google: fs.google, apple: fs.apple,
    notify: async (userId, kind, o) => { sent.push({ userId, kind, ...o }); },
    alertAdmins: async (subject, text) => { alerts.push({ subject, text }); },
    audit: async (actor, action, target, detail) => { await db.q(`insert into access_audit_log (actor, action, target, detail) values ($1,$2,$3,$4)`, [actor, action, target, JSON.stringify(detail || {})]); },
    cfg: async () => ({ planId: 'CCU_MONTHLY', graceDays: 3 }), now: () => clock ?? Date.now(),
    events: {
      begin: (key, type) => flow.claimEvent(db.rpc, key, key.split(':')[0], type),
      async finish(key, outcome) { await db.q(`update payment_events set processed_at = now(), outcome = $2 where event_key = $1`, [key, outcome]); },
      async fail(key, why) { await db.q(`update payment_events set processed_at = null, outcome = $2 where event_key = $1`, [key, 'failed:' + why]); },
    },
    ...extra,
  };
  const google = (messageId, data) => storeflow.handleGoogleMessage(deps, { messageId, data });
  const apple = (uuid, notificationType, info, signedDateMs) => storeflow.handleAppleNotification(deps, { uuid, notificationType, signedDateMs, info });
  return { deps, sent, alerts, setNow: (ms) => { clock = ms; }, flow: storeflow, google, apple };
}
