// The migration on production-SHAPED legacy data (the database as it is today, before this change): historical capture time, auto-renew mandates, existing expiry and grace.
// Every test starts from legacyDb() (the old schema, the old rows), runs the real migration file, and then drives payflow.mjs against a fake Razorpay.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { legacyDb, migrationSql, isolationSql, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, PRICE, addMonth } from './support.mjs';
after(stopServer);
const DAY = 864e5;
const run = async (db, sql = migrationSql()) => { const c = await db.pool.connect(); try { await c.query(sql); await c.query(isolationSql()); } finally { c.release(); } };      // then the D3 isolation migration, as in production order
let seq = 0;
const subId = () => 'sub_Nk' + String(++seq).padStart(10, '0') + 'x';                                  // 16 characters after sub_, like Razorpay's
const payId = () => 'pay_Nk' + String(++seq).padStart(10, '0') + 'y';

/** The old schema: a subscription row, and a renewal payment row per charge (order_id = the subscription id, transaction_id = the payment). Dates are days AGO. */
async function legacyAccount(db, o = {}) {
  const u = o.user ?? await db.user(); const ref = o.ref ?? subId();
  for (let i = 0; i < (o.payments ?? 0); i++) {
    const ago = (o.lastAgo ?? 3) + (o.payments - 1 - i) * (o.step ?? 30);
    const id = payId();
    await db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, created_at, updated_at)
                values ($1,$1,'razorpay',$2,$3,$4,$5,'CCU_MONTHLY',$3,'captured',$6, now() - ($7 || ' days')::interval, now() - ($7 || ' days')::interval)`,
      [u, id, o.order ? 'order_' + id : ref, PRICE, o.status ?? 'captured', o.refunded ?? 0, String(ago)]);
  }
  if (o.sub !== false) await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, auto_renew_status, expiry_date, grace_until, verification_status)
      values ($1,$1,'web','CCU_MONTHLY',$2,$3,$4,$5, now() + ($6 || ' days')::interval, ${o.graceDays === undefined ? 'null' : "now() + ($7 || ' days')::interval"}, 'verified')`,
    [u, o.subRef ?? ref, o.subStatus ?? 'active', o.mandate ?? 'active', o.auto ?? true, String(o.expiryDays ?? 27), ...(o.graceDays === undefined ? [] : [String(o.graceDays)])]);
  return { u, ref };
}
const periodsOf = (db, u) => db.q(`select payment_id, status, captured_at, captured_at_basis, captured_at_estimated, period_start, period_end, legacy from payment_periods where user_id=$1 order by captured_at, id`, [u]);
const subRow = async (db, u) => (await db.q(`select * from user_subscriptions where user_id=$1 and platform='web'`, [u]))[0];
const near = (a, b, tol = 90000) => assert.ok(Math.abs(new Date(a).getTime() - new Date(b).getTime()) <= tol, `${new Date(a).toISOString()} is not within ${tol}ms of ${new Date(b).toISOString()}`);
const report = (db, u) => db.q(`select category, detail from ccu_migration_report where user_id=$1`, [u]).then((r) => r.map((x) => x.category));

// ---------------------------------------------------------------- Phase 1: historical capture time (1, 3, 6 and 12 legacy auto-renew payments)
for (const n of [1, 3, 6, 12]) {
  test(`${[1, 3, 6, 12].indexOf(n) + 1}. ${n} legacy auto-renew payment(s) with sub_ identifiers: dated when they happened, not at migration time; the existing paid-through date is kept; a rerun changes nothing`, async () => {
    const db = await legacyDb();
    const { u, ref } = await legacyAccount(db, { payments: n, lastAgo: 3, expiryDays: 27 });          // last charge 3 days ago; the old code gave +30 days from it: 27 days left
    const before = await subRow(db, u);
    await run(db);
    const ps = await periodsOf(db, u);
    assert.equal(ps.length, n);
    for (const p of ps) { assert.equal(p.legacy, true); assert.equal(p.captured_at_basis, 'renewal_row_created'); assert.equal(p.captured_at_estimated, false, 'a renewal row is created by our server when the charge arrives: recorded, not estimated'); }
    // historical order and dates: the first charge was (n-1)*30+3 days ago, the last 3 days ago; none is dated at migration time (except, by coincidence, none)
    near(ps[0].captured_at, Date.now() - ((n - 1) * 30 + 3) * DAY); near(ps[n - 1].captured_at, Date.now() - 3 * DAY);
    for (let i = 1; i < n; i++) assert.ok(new Date(ps[i].captured_at) > new Date(ps[i - 1].captured_at), 'history is in order');
    assert.ok(new Date(ps[0].period_start) < new Date(Date.now() - ((n - 1) * 30 + 2) * DAY), 'the first period starts in the past, at the first charge');
    const last = ps[n - 1];
    assert.ok(new Date(last.period_end) > new Date(Date.now() + 20 * DAY) && new Date(last.period_end) < new Date(Date.now() + 45 * DAY), 'the last historical period ends about a month after the last charge, not hundreds of days from now: ' + last.period_end);
    // the account keeps exactly the paid-through date it had
    const after_ = await subRow(db, u);
    assert.equal(new Date(after_.expiry_date).getTime(), new Date(before.expiry_date).getTime(), 'expiry preserved to the millisecond');
    assert.ok(new Date(after_.expiry_date) < new Date(Date.now() + 40 * DAY), `${n} payments must never grant ${n} extra months`);
    assert.equal(after_.purchase_reference, ref, 'the provider subscription id stays on the row');
    assert.ok(!(await report(db, u)).includes('extended'), 'the preview report does not list the account as extended');
    // a second run changes no period and no date
    const snap = async () => JSON.stringify([await periodsOf(db, u), (await subRow(db, u)).expiry_date, (await db.q(`select provider_ref, status, reconcile_required from payment_mandates where user_id=$1 order by provider_ref`, [u]))]);
    const s1 = await snap();
    await db.q(`update payment_transactions set updated_at = now() where user_id=$1`, [u]);                // a later touch of the live rows must not move anything
    await run(db);
    assert.equal(await snap(), s1, 'rerun: identical periods, expiry and mandates');
    await db.close();
  });
}

test('capture-time provenance: the audit log wins when it has the payment; an order payment is an ESTIMATE, capped, and flagged; a live updated_at changed by the migration is never used', async () => {
  const db = await legacyDb(); const u = await db.user();
  const mk = (id, status, createdAgo, updatedAgo) => db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, created_at, updated_at)
      values ($1,$1,'razorpay',$2,'order_'||$2,$3,$4,'CCU_MONTHLY','order_'||$2,'captured',$5, now() - ($6 || ' days')::interval, now() - ($7 || ' days')::interval)`, [u, id, PRICE, status, status === 'refunded' ? PRICE : 0, String(createdAgo), String(updatedAgo)]);
  await mk('pay_audit0000000001', 'captured', 40, 39);                                                   // we have the moment the server applied it
  await db.q(`insert into access_audit_log (at, actor, action, target, detail) values (now() - interval '39 days 20 hours', 'gateway:razorpay', 'payment_captured', 'pay_audit0000000001', '{}')`);
  await mk('pay_capped000000001', 'captured', 20, 2);                                                    // updated again long after the order: capped at order time + 1 day
  await mk('pay_refund000000001', 'refunded', 10, 1);                                                    // updated_at is the REFUND time: never used as the capture time
  await run(db);
  const ps = Object.fromEntries((await periodsOf(db, u)).map((p) => [p.payment_id, p]));
  assert.equal(ps.pay_audit0000000001.captured_at_basis, 'audit_log'); assert.equal(ps.pay_audit0000000001.captured_at_estimated, false);
  near(ps.pay_audit0000000001.captured_at, Date.now() - (39 * DAY + 20 * 36e5), 36e5);
  assert.equal(ps.pay_capped000000001.captured_at_basis, 'order_updated_at'); assert.equal(ps.pay_capped000000001.captured_at_estimated, true);
  assert.ok(new Date(ps.pay_capped000000001.captured_at) <= new Date(Date.now() - 19 * DAY + 5000), 'capped at order time + 1 day, not the later update (2 days ago)');
  assert.equal(ps.pay_refund000000001.captured_at_basis, 'order_created_at'); assert.equal(ps.pay_refund000000001.captured_at_estimated, true);
  assert.ok(new Date(ps.pay_refund000000001.captured_at) < new Date(Date.now() - 9 * DAY), 'a refunded payment is dated by its order, not by the refund');
  assert.ok((await report(db, u)).includes('estimated_period'), 'the preview report lists the account: some periods are estimated');
  assert.equal((await db.q(`select count(*)::int n from ccu_legacy_payment_snapshot where user_id=$1`, [u]))[0].n, 3, 'the original rows were copied before anything was updated');
  await db.close();
});

// ---------------------------------------------------------------- Phase 2: mandates
test('5-7. legacy mandates: active is kept (and flagged to verify), cancelled stays cancelled, unknown status is NOT invented, a duplicate reference is recorded once and reported, ids and owners are exact', async () => {
  const db = await legacyDb();
  const A = await legacyAccount(db, { payments: 2, mandate: 'active', auto: true });
  const B = await legacyAccount(db, { payments: 2, mandate: 'cancelled', auto: false, expiryDays: 5 });
  const C = await legacyAccount(db, { payments: 2, mandate: 'none', auto: true });                       // a sub_ id on the row, but the old code never recorded a status; the flag says auto-renew
  const D = await legacyAccount(db, { payments: 1, mandate: 'none', auto: false });                       // a sub_ id and nothing else
  const E = await legacyAccount(db, { payments: 1, mandate: 'none', auto: false, subRef: 'order_Nk0000000001', order: true });   // not a subscription reference at all
  const dupRef = subId(); const F = await legacyAccount(db, { payments: 1, ref: dupRef }); const G = await legacyAccount(db, { payments: 1, ref: dupRef, subRef: subId() });   // the same subscription id on two accounts' payments (a row's reference is unique, a payment's order_id is not)
  await run(db);
  const m = Object.fromEntries((await db.q(`select provider_ref, user_id, status, reconcile_required, evidence, source from payment_mandates`)).map((x) => [x.provider_ref, x]));
  assert.equal(m[A.ref].user_id, A.u); assert.equal(m[A.ref].status, 'active'); assert.equal(m[A.ref].reconcile_required, true, 'active on the OLD record only: still has to be read from the provider'); assert.equal(m[A.ref].source, 'legacy_backfill');
  assert.equal(m[B.ref].user_id, B.u); assert.equal(m[B.ref].status, 'cancelled'); assert.equal(m[B.ref].reconcile_required, false, 'a recorded cancellation is kept');
  assert.equal(m[C.ref].status, 'unverified'); assert.equal(m[C.ref].reconcile_required, true); assert.equal(m[C.ref].evidence, 'legacy_row_auto_renew_flag');
  assert.equal(m[D.ref].status, 'unverified'); assert.equal(m[D.ref].reconcile_required, true); assert.equal(m[D.ref].evidence, 'legacy_row_none');
  assert.ok(!Object.keys(m).includes('order_Nk0000000001'), 'an order id is never a mandate');
  assert.equal((await db.q(`select count(*)::int n from payment_mandates where provider_ref=$1`, [dupRef]))[0].n, 1, 'a duplicate reference becomes ONE mandate');
  const loser = [F, G].find((x) => x.u !== m[dupRef].user_id);
  assert.ok((await report(db, loser.u)).includes('duplicate_mandate_reference'), 'the other account is listed for an administrator');
  assert.ok((await report(db, A.u)).includes('mandate_requires_reconciliation'));
  assert.ok(!(await report(db, B.u)).includes('mandate_requires_reconciliation'));
  // what the person sees: an unverified mandate with evidence of auto-renew shows auto-renew ON (so the cancel button exists); with no such evidence it does not
  assert.equal((await subRow(db, A.u)).auto_renew_status, true); assert.equal((await subRow(db, C.u)).auto_renew_status, true); assert.equal((await subRow(db, B.u)).auto_renew_status, false);
  assert.equal((await db.q(`select count(*)::int n from payment_mandate_events where event='legacy_backfill'`))[0].n, Object.keys(m).length);
  // a rerun creates nothing new
  await run(db);
  assert.equal((await db.q(`select count(*)::int n from payment_mandates`))[0].n, Object.keys(m).length, 'rerun: no duplicate mandates');
  assert.equal((await db.q(`select count(*)::int n from payment_mandate_events where event='legacy_backfill'`))[0].n, Object.keys(m).length);
  await db.close();
});

test('the person can cancel after the migration: every open legacy mandate is stopped at the provider, a reference the provider does not know is NOT assumed cancelled (an administrator decides), a failure leaves it retryable', async () => {
  const db = await legacyDb(); const fp = fakeRazorpay();
  const A = await legacyAccount(db, { payments: 2, mandate: 'active', auto: true });
  const C = await legacyAccount(db, { payments: 2, mandate: 'none', auto: true });
  const H = await legacyAccount(db, { payments: 2, mandate: 'none', auto: true });
  fp.state.subs[A.ref] = { id: A.ref, status: 'active', current_start: 1, current_end: 2 };
  fp.state.subs[C.ref] = { id: C.ref, status: 'active' };                                                // H.ref is unknown to the provider (404)
  await run(db); const w = wire(db, fp);
  assert.deepEqual(await Promise.all([A, C, H].map(async (x) => (await db.rpc('ccu_mandates_for_cancel', { p_user: x.u })).length)), [1, 1, 1], 'a cancellation path exists for each');
  const rA = await w.flow.cancelAutoRenew(w.deps, { userId: A.u, actor: 'user' });
  assert.equal(rA.status, 200); assert.ok(fp.state.calls.some((c) => c[0] === 'POST' && c[1] === `/subscriptions/${A.ref}/cancel`));
  assert.equal(fp.state.subs[A.ref].cancel_at_cycle_end, 1, 'cancelled at the end of the cycle already paid for');
  assert.equal((await db.q(`select status from payment_mandates where provider_ref=$1`, [A.ref]))[0].status, 'cancel_requested');
  assert.equal((await subRow(db, A.u)).auto_renew_status, false); assert.ok(new Date((await subRow(db, A.u)).expiry_date) > new Date(), 'access continues to the paid-through date');
  fp.state.cancelFailures = 1;
  const bad = await w.flow.cancelAutoRenew(w.deps, { userId: C.u, actor: 'user' });
  assert.equal(bad.status, 502); assert.equal((await db.q(`select status from payment_mandates where provider_ref=$1`, [C.ref]))[0].status, 'unverified', 'not marked cancelled without the provider\'s confirmation');
  assert.equal((await w.flow.cancelAutoRenew(w.deps, { userId: C.u, actor: 'user' })).status, 200, 'retry works');
  const rH = await w.flow.cancelAutoRenew(w.deps, { userId: H.u, actor: 'user' });
  assert.equal(rH.status, 409); assert.equal(rH.body.error, 'cancel_needs_review');
  const hm = (await db.q(`select status, provider_status, reconcile_required from payment_mandates where provider_ref=$1`, [H.ref]))[0];
  assert.deepEqual(hm, { status: 'unverified', provider_status: 'not_found', reconcile_required: true }, 'unknown to the provider is NOT assumed cancelled (a wrong key or test/live mode looks the same): it is left for an administrator');
  assert.ok(w.alerts.some((a) => /could not be found at the payment provider/.test(a.subject)), 'the administrators are told');
  await db.close();
});

test('reconciliation reads the provider (read only) and records what it says; an unreachable provider leaves the mandate marked; a checkout is not started on top of an unreconciled mandate', async () => {
  const db = await legacyDb(); const fp = fakeRazorpay();
  const A = await legacyAccount(db, { payments: 2, mandate: 'none', auto: true });
  const B = await legacyAccount(db, { payments: 2, mandate: 'none', auto: false });
  const C = await legacyAccount(db, { payments: 2, mandate: 'active', auto: true });
  fp.state.subs[A.ref] = { id: A.ref, status: 'active' }; fp.state.subs[B.ref] = { id: B.ref, status: 'cancelled' };
  await run(db); const w = wire(db, fp);
  fp.state.readFailures = 1;
  const down = await w.flow.reconcileMandates(w.deps, { actor: 'admin@ccu.example' });
  assert.ok(down.some((x) => x.result === 'provider_unreachable')); assert.equal((await db.q(`select count(*)::int n from payment_mandates where reconcile_required`))[0].n >= 1, true, 'the unreachable one is still marked');
  fp.state.calls.length = 0;
  const out = await w.flow.reconcileMandates(w.deps, { actor: 'admin@ccu.example' });
  assert.ok(fp.state.calls.every((c) => c[0] === 'GET'), 'reconciliation never writes to the provider');
  const m = Object.fromEntries((await db.q(`select provider_ref, status, reconcile_required, provider_status from payment_mandates`)).map((x) => [x.provider_ref, x]));
  assert.equal(m[A.ref].status, 'active'); assert.equal(m[A.ref].reconcile_required, false);
  assert.equal(m[B.ref].status, 'cancelled'); assert.equal(m[B.ref].reconcile_required, false);
  assert.equal(m[C.ref].status, 'active', 'a reference the provider does not have is NOT assumed cancelled: the mandate keeps the status it had (here: active) and is flagged'); assert.equal(m[C.ref].provider_status, 'not_found'); assert.equal(m[C.ref].reconcile_required, true, 'it stays on the administrators\' list');
  assert.equal((await subRow(db, A.u)).auto_renew_status, true, 'the provider says active: auto-renew shows on'); assert.equal((await subRow(db, B.u)).auto_renew_status, false);
  assert.ok(out.length >= 1 && down.length === 3, "all three were attempted in the first pass; the second finished what was left");
  // a rerun of the migration does not undo a reconciled status
  await run(db);
  assert.equal((await db.q(`select status from payment_mandates where provider_ref=$1`, [B.ref]))[0].status, 'cancelled');
  assert.equal((await db.q(`select reconcile_required from payment_mandates where provider_ref=$1`, [A.ref]))[0].reconcile_required, false);
  // checkout: a new auto-renew subscription is not created while an old one is unverified: it is reconciled first
  const D = await legacyAccount(db, { payments: 1, mandate: 'none', auto: true }); fp.state.subs[D.ref] = { id: D.ref, status: 'active' };
  await run(db);
  const body = { auto_renew_consent: true, consent_version: (await import('../../supabase/functions/_shared/policy.mjs')).CONSENT_VERSION, terms_version: (await import('../../supabase/functions/_shared/policy.mjs')).TERMS_VERSION };
  fp.state.calls.length = 0;
  const co = await w.flow.beginCheckout(w.deps, { userId: D.u, email: 'd@example.com', mode: 'auto_renew', body });
  assert.ok(!fp.state.calls.some((c) => c[0] === 'POST' && c[1] === '/subscriptions'), 'no second subscription is created at the provider');
  assert.equal((await db.q(`select reconcile_required from payment_mandates where provider_ref=$1`, [D.ref]))[0].reconcile_required, false, 'the old reference was reconciled first');
  assert.ok(co.status === 409 || co.status === 200, 'then the normal checkout rules apply: ' + JSON.stringify(co.body).slice(0, 120));
  await db.close();
});

// ---------------------------------------------------------------- Phase 4: existing entitlements
test('9. operator-adjusted expiry LATER than the ledger: kept, not shortened; new payments then chain after it', async () => {
  const db = await legacyDb(); const fp = fakeRazorpay();
  const { u } = await legacyAccount(db, { payments: 1, lastAgo: 5, expiryDays: 60, mandate: 'none', auto: false });          // the ledger alone says +25 days; an operator granted +60
  await run(db);
  assert.ok(Math.abs(new Date((await subRow(db, u)).expiry_date) - (Date.now() + 60 * DAY)) < 90000);
  assert.ok((await report(db, u)).includes('unchanged')); assert.ok(!(await report(db, u)).includes('shortened'));
  // a payment made now starts after the preserved date
  const w = wire(db, fp); const order = (await w.flow.beginCheckout(w.deps, { userId: u, email: 'x@example.com', mode: 'one_time', body: {} })).body.order_id;
  const pay = fp.state.capture({ order_id: order, notes: { user_id: u } });
  await w.flow.settleRazorpayPayment(w.deps, { paymentId: pay.id, ref: order, kind: 'order', userId: u, actor: 'verify-payment' });
  const exp = new Date((await subRow(db, u)).expiry_date).getTime();
  assert.ok(Math.abs(exp - addMonth(Date.now() + 60 * DAY)) < 90000, 'the new month is added AFTER the 60 days the customer already had');
  await db.close();
});

test('9b. expiry EARLIER than the ledger would compute: kept as it was, never automatically extended; the report says the ledger would be later', async () => {
  const db = await legacyDb();
  const { u } = await legacyAccount(db, { payments: 2, lastAgo: 2, expiryDays: 5, mandate: 'none', auto: false });
  await run(db);
  assert.ok(Math.abs(new Date((await subRow(db, u)).expiry_date) - (Date.now() + 5 * DAY)) < 90000);
  const cats = await report(db, u); assert.ok(cats.includes('ledger_would_be_later_not_applied')); assert.ok(!cats.includes('extended'));
  await db.close();
});

test('10. a legacy grace period is preserved with its original end date, and no new grace is created for anyone', async () => {
  const db = await legacyDb();
  const g = await legacyAccount(db, { payments: 2, lastAgo: 33, expiryDays: -3, subStatus: 'in_grace', graceDays: 2, mandate: 'none', auto: false });   // in grace until 2 days from now
  const p = await legacyAccount(db, { payments: 2, lastAgo: 33, expiryDays: -3, subStatus: 'expired', mandate: 'none', auto: false });                  // expired, no grace
  const before = await subRow(db, g.u);
  await run(db);
  const after_ = await subRow(db, g.u);
  assert.equal(after_.subscription_status, 'in_grace'); assert.equal(new Date(after_.grace_until).getTime(), new Date(before.grace_until).getTime(), 'the original end date');
  assert.equal(new Date(after_.expiry_date).getTime(), new Date(before.expiry_date).getTime());
  assert.ok((await report(db, g.u)).includes('legacy_grace_preserved'));
  const pe = await subRow(db, p.u); assert.equal(pe.subscription_status, 'expired'); assert.equal(pe.grace_until, null, 'no grace was introduced');
  // once the preserved grace has passed, the account is expired: preserving a grace period never creates a new one
  await db.q(`update entitlement_floors set grace_until = now() - interval '1 minute' where user_id=$1`, [g.u]);
  await db.rpc('ccu_sync_web', { p_user: g.u });
  assert.equal((await subRow(db, g.u)).subscription_status, 'expired');
  await db.close();
});

test('fully refunded payment on a row the old code never ended: access is NOT silently shortened; the report proposes it for review; an administrator can decide with a written reason', async () => {
  const db = await legacyDb();
  const { u } = await legacyAccount(db, { payments: 1, lastAgo: 5, expiryDays: 25, status: 'refunded', refunded: PRICE, mandate: 'none', auto: false });
  await run(db);
  assert.equal((await db.q(`select status from payment_periods where user_id=$1`, [u]))[0].status, 'reversed');
  const kept = await subRow(db, u);
  assert.ok(Math.abs(new Date(kept.expiry_date) - (Date.now() + 25 * DAY)) < 90000, 'the customer\'s paid-through date is still there');
  assert.ok((await report(db, u)).includes('shortening_proposed_needs_review'));
  const fp = fakeRazorpay(); const w = wire(db, fp);
  assert.equal((await w.flow.adminVoidFloor(w.deps, { userId: u, admin: 'admin@ccu.example', reason: 'x' })).status, 400, 'a written reason is required');
  const r = await w.flow.adminVoidFloor(w.deps, { userId: u, admin: 'admin@ccu.example', reason: 'every payment behind this date was refunded in full; confirmed with the provider' });
  assert.equal(r.status, 200);
  const done = await subRow(db, u); assert.ok(new Date(done.expiry_date) <= new Date(Date.now() + 5000), 'now it follows the ledger: nothing valid is left'); assert.ok(['refunded', 'expired'].includes(done.subscription_status));
  const a = (await db.q(`select actor, detail from access_audit_log where action='admin_floor_voided'`))[0]; assert.equal(a.actor, 'admin@ccu.example');
  assert.equal((await db.q(`select count(*)::int n from payment_reversals`))[0].n, 0, 'an administrative adjustment creates NO refund record');
  await db.close();
});

test('partially refunded payment: the month still counts and the preserved date stands', async () => {
  const db = await legacyDb();
  const { u } = await legacyAccount(db, { payments: 1, lastAgo: 5, expiryDays: 25, status: 'partially_refunded', refunded: 20000, mandate: 'none', auto: false });
  await run(db);
  const p = (await periodsOf(db, u))[0]; assert.equal(p.status, 'valid');
  assert.ok(Math.abs(new Date((await subRow(db, u)).expiry_date) - (Date.now() + 25 * DAY)) < 90000);
  await db.close();
});

test('a VERIFIED full refund of the LATEST legacy payment lowers the preserved date by that month and tells the administrators; refunding an OLD month changes nothing (older reversal, newer paid periods)', async () => {
  const db = await legacyDb(); const fp = fakeRazorpay();
  const { u } = await legacyAccount(db, { payments: 3, lastAgo: 3, step: 30, expiryDays: 27, mandate: 'none', auto: false });
  await run(db); const w = wire(db, fp);
  const ids = (await periodsOf(db, u)).map((p) => p.payment_id);
  for (const id of ids) fp.state.capture({ id, amount: PRICE, order_id: 'order_x' + id, notes: { user_id: u } });
  const expiry = async () => new Date((await subRow(db, u)).expiry_date).getTime();
  const before = await expiry();
  // the OLDEST month (63 days ago) is refunded: it was consumed long ago, and two newer payments cover today
  assert.equal(await w.flow.handleRefundEvent(w.deps, { refundId: fp.state.refund(ids[0]).id, paymentId: ids[0] }), 'refunded');
  assert.equal(await expiry(), before, 'an old reversal does not cut newer paid time');
  assert.equal(w.alerts.filter((a) => /lowered/.test(a.subject)).length, 0);
  assert.equal((await periodsOf(db, u))[0].status, 'reversed');
  // the LATEST month (3 days ago) is refunded: that month, and only that month, goes
  assert.equal(await w.flow.handleRefundEvent(w.deps, { refundId: fp.state.refund(ids[2]).id, paymentId: ids[2] }), 'refunded');
  const after_ = await expiry();
  assert.ok(before - after_ >= 27 * DAY && before - after_ <= 32 * DAY, 'lowered by about one month: ' + (before - after_) / DAY + ' days');
  assert.ok(w.alerts.some((a) => /lowered/.test(a.subject)), 'administrators are told');
  assert.equal((await db.q(`select count(*)::int n from access_audit_log where action='floor_lowered_by_reversal'`))[0].n, 1);
  assert.deepEqual((await periodsOf(db, u)).map((p) => p.status), ['reversed', 'valid', 'reversed']);
  await db.close();
});

test('8. the migration is idempotent on a mixed account base, and the snapshot taken on the first run is not overwritten by the second', async () => {
  const db = await legacyDb();
  await legacyAccount(db, { payments: 4, mandate: 'active', auto: true }); await legacyAccount(db, { payments: 2, mandate: 'cancelled', auto: false }); await legacyAccount(db, { payments: 1, lastAgo: 40, expiryDays: -10, subStatus: 'expired', mandate: 'none', auto: false });
  await run(db);
  const dump = async () => JSON.stringify({ p: await db.q(`select payment_id, status, captured_at, captured_at_basis, period_start, period_end from payment_periods order by payment_id`), s: await db.q(`select user_id, subscription_status, expiry_date, grace_until, auto_renew_status, mandate_status, purchase_reference, version from user_subscriptions order by user_id`),
    m: await db.q(`select provider_ref, status, reconcile_required from payment_mandates order by provider_ref`), f: await db.q(`select user_id, paid_through, grace_until from entitlement_floors order by user_id`), snap: await db.q(`select count(*)::int n, min(snapshot_at) t from ccu_legacy_payment_snapshot`), meta: await db.q(`select at from ccu_migration_meta`) });
  const d1 = await dump(); await run(db); await run(db);
  assert.equal(await dump(), d1);
  await db.close();
});
