// The administrator workflow for unverified (migrated) mandates, on a REAL PostgreSQL and a fake Razorpay. No real cancellation is ever made: the fake provider records what it was asked.
// What these prove: the list shows what must be verified; verify is read-only at the provider; cancel closes a mandate only when the provider confirms; "not found", "unavailable" and an unknown
// status are never turned into "cancelled" or "active"; a reason is mandatory; the administrator, time and provider's answer are stored. What they do NOT prove: Razorpay's real error shapes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { legacyDb, migrationSql, isolationSql, stopServer } from './harness.mjs';
import { fakeRazorpay, wire, PRICE } from './support.mjs';
after(stopServer);
const run = async (db) => { const c = await db.pool.connect(); try { await c.query(migrationSql()); await c.query(isolationSql()); } finally { c.release(); } };
let seq = 0; const subId = () => 'sub_Nk' + String(++seq).padStart(10, '0') + 'x', payId = () => 'pay_Nk' + String(++seq).padStart(10, '0') + 'y';
const ADMIN = 'admin@ccu.example', WHY = 'Reconciling migrated auto-renewals before go-live';

async function legacyAccount(db, o = {}) {
  const u = await db.user(); const ref = subId();
  await db.q(`update auth.users set email=$2 where id=$1`, [u, `user${seq}@example.com`]);
  for (let i = 0; i < 2; i++) { const id = payId(); await db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, created_at, updated_at)
      values ($1,$1,'razorpay',$2,$3,$4,'captured','CCU_MONTHLY',$3,'captured',0, now() - ($5 || ' days')::interval, now() - ($5 || ' days')::interval)`, [u, id, ref, PRICE, String(3 + (1 - i) * 30)]); }
  await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, auto_renew_status, expiry_date, verification_status)
      values ($1,$1,'web','CCU_MONTHLY',$2,'active',$3,$4, now() + interval '27 days','verified')`, [u, ref, o.mandate ?? 'none', o.auto ?? true]);
  return { u, ref };
}
async function setup(n = 1) {
  const db = await legacyDb(); const fp = fakeRazorpay(); const accts = []; for (let i = 0; i < n; i++) accts.push(await legacyAccount(db));
  await run(db); const w = wire(db, fp); return { db, fp, w, accts };
}
const mand = async (db, ref) => (await db.q(`select * from payment_mandates where provider_ref=$1`, [ref]))[0];
const ev = (db, ref, name) => db.q(`select e.detail, e.at from payment_mandate_events e join payment_mandates m on m.id = e.mandate_id where m.provider_ref=$1 and e.event=$2 order by e.id`, [ref, name]);
const act = (w, ref, action, o = {}) => w.flow.adminMandateAction(w.deps, { ref, action, admin: o.admin ?? ADMIN, reason: 'reason' in o ? o.reason : WHY });

test('M1. the list shows each unverified mandate with its account, provider reference, our status and the provider\'s status; verified ones are not listed', async () => {
  const { db, fp, w, accts } = await setup(2);
  const r = (await w.flow.adminMandateReport(w.deps)).body.mandates;
  assert.equal(r.length, 2);
  const x = r.find((m) => m.ref === accts[0].ref);
  assert.equal(x.user_id, accts[0].u); assert.match(x.email, /@example\.com$/); assert.equal(x.local_status, 'unverified'); assert.equal(x.provider_status, null); assert.equal(x.verification, 'not_verified'); assert.ok(x.evidence);
  fp.state.subs[accts[0].ref] = { id: accts[0].ref, status: 'active' };
  await act(w, accts[0].ref, 'verify');
  const r2 = (await w.flow.adminMandateReport(w.deps)).body.mandates;
  assert.deepEqual(r2.map((m) => m.ref), [accts[1].ref], 'a verified mandate leaves the list; the other is still there');
  await db.close();
});

test('M2. verify, provider says active: recorded as active ONLY because the provider said so; administrator, reason, time and the provider\'s response are stored; the provider is not written to', async () => {
  const { db, fp, w, accts } = await setup(1); const { u, ref } = accts[0];
  fp.state.subs[ref] = { id: ref, status: 'active', plan_id: 'plan_X', paid_count: 2, current_end: 1800000000, customer_id: 'cust_SECRET', notes: { email: 'p@example.com' } };
  fp.state.calls.length = 0;
  const r = await act(w, ref, 'verify');
  assert.equal(r.status, 200); assert.equal(r.body.outcome, 'verified'); assert.equal(r.body.provider_status, 'active');
  assert.ok(fp.state.calls.every((c) => c[0] === 'GET'), 'verify is read only at the provider');
  const m = await mand(db, ref); assert.equal(m.status, 'active'); assert.equal(m.reconcile_required, false); assert.equal(m.provider_status, 'active'); assert.ok(m.reconciled_at);
  const [e] = await ev(db, ref, 'admin_verify');
  assert.equal(e.detail.admin, ADMIN); assert.equal(e.detail.reason, WHY); assert.equal(e.detail.outcome, 'verified'); assert.equal(e.detail.provider_status, 'active'); assert.equal(e.detail.http_status, 200); assert.ok(e.at);
  assert.equal(e.detail.provider_response.plan_id, 'plan_X'); assert.equal(e.detail.provider_response.paid_count, 2);
  assert.ok(!JSON.stringify(e.detail).includes('cust_SECRET') && !JSON.stringify(e.detail).includes('p@example.com'), 'customer details of the provider\'s answer are not copied');
  const a = (await db.q(`select actor, detail from access_audit_log where action='admin_mandate_verify'`))[0]; assert.equal(a.actor, ADMIN); assert.equal(a.detail.reason, WHY);
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, true);
  await db.close();
});

test('M3. verify, provider says cancelled / completed: recorded as such, and access is recalculated without the mandate', async () => {
  const { db, fp, w, accts } = await setup(2);
  fp.state.subs[accts[0].ref] = { id: accts[0].ref, status: 'cancelled' }; fp.state.subs[accts[1].ref] = { id: accts[1].ref, status: 'completed' };
  await act(w, accts[0].ref, 'verify'); await act(w, accts[1].ref, 'verify');
  assert.equal((await mand(db, accts[0].ref)).status, 'cancelled'); assert.equal((await mand(db, accts[1].ref)).status, 'completed');
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [accts[0].u]))[0].auto_renew_status, false);
  assert.ok(new Date((await db.q(`select expiry_date from user_subscriptions where user_id=$1`, [accts[0].u]))[0].expiry_date) > new Date(), 'paid access is not cut');
  await db.close();
});

test('M4. provider does not know the reference: recorded as NOT FOUND, never as cancelled; it can be closed only afterwards, in writing', async () => {
  const { db, fp, w, accts } = await setup(1); const { u, ref } = accts[0];
  // closing it before the provider has said "not found" is refused
  let r = await act(w, ref, 'resolve_not_found'); assert.equal(r.status, 409); assert.equal(r.body.error, 'provider_has_not_said_not_found'); assert.equal((await mand(db, ref)).status, 'unverified');
  r = await act(w, ref, 'verify');
  assert.equal(r.status, 200); assert.equal(r.body.outcome, 'not_found');
  let m = await mand(db, ref); assert.equal(m.status, 'unverified', 'not assumed cancelled'); assert.equal(m.provider_status, 'not_found'); assert.equal(m.reconcile_required, true);
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [u]))[0].auto_renew_status, true, 'the person still sees auto-renew and can still try to cancel it');
  const row = (await w.flow.adminMandateReport(w.deps)).body.mandates[0]; assert.equal(row.verification, 'not_found_at_provider'); assert.equal(row.last_admin_action.admin, ADMIN);
  // the administrator confirms elsewhere that it does not exist and closes it, with a reason
  r = await act(w, ref, 'resolve_not_found', { reason: 'Checked in the Razorpay dashboard: no such subscription in live mode' });
  assert.equal(r.status, 200); m = await mand(db, ref); assert.equal(m.status, 'cancelled'); assert.equal(m.reconcile_required, false);
  const [e] = await ev(db, ref, 'closed_by_admin_after_not_found'); assert.equal(e.detail.admin, ADMIN);
  assert.equal((await w.flow.adminMandateReport(w.deps)).body.mandates.length, 0);
  await db.close();
});

test('M5. provider unavailable: nothing changes, the failure is shown, and a retry works', async () => {
  const { db, fp, w, accts } = await setup(1); const { ref } = accts[0];
  fp.state.subs[ref] = { id: ref, status: 'active' }; fp.state.readFailures = 1;
  const r = await act(w, ref, 'verify');
  assert.equal(r.status, 502); assert.equal(r.body.outcome, 'unavailable');
  const m = await mand(db, ref); assert.equal(m.status, 'unverified'); assert.equal(m.last_error, 'provider_unavailable'); assert.equal(m.reconcile_required, true);
  assert.equal((await w.flow.adminMandateReport(w.deps)).body.mandates[0].verification, 'provider_unavailable');
  assert.equal((await ev(db, ref, 'admin_verify'))[0].detail.outcome, 'unavailable');
  const again = await act(w, ref, 'verify'); assert.equal(again.status, 200); assert.equal((await mand(db, ref)).status, 'active'); assert.equal((await mand(db, ref)).last_error, null);
  await db.close();
});

test('M6. a status we do not recognise is not guessed: the mandate stays unverified and the answer is recorded', async () => {
  const { db, fp, w, accts } = await setup(1); const { ref } = accts[0];
  fp.state.subs[ref] = { id: ref, status: 'some_new_status' };
  const r = await act(w, ref, 'verify');
  assert.equal(r.status, 200); assert.equal(r.body.result.unrecognised, true);
  const m = await mand(db, ref); assert.equal(m.status, 'unverified'); assert.match(m.last_error, /unrecognised provider status/); assert.equal(m.reconcile_required, true);
  assert.equal((await ev(db, ref, 'admin_verify'))[0].detail.provider_status, 'some_new_status');
  await db.close();
});

test('M7. cancel: the provider is asked (the fake, never a real one); the mandate is closed only when the provider confirms; failures leave it open; the answer is recorded', async () => {
  const { db, fp, w, accts } = await setup(3);
  const [A, B, C] = accts;
  fp.state.subs[A.ref] = { id: A.ref, status: 'active', current_start: 1, current_end: 2 }; fp.state.subs[B.ref] = { id: B.ref, status: 'active' };      // C is unknown to the provider
  // success
  let r = await act(w, A.ref, 'cancel');
  assert.equal(r.status, 200); assert.ok(fp.state.calls.some((c) => c[0] === 'POST' && c[1] === `/subscriptions/${A.ref}/cancel`)); assert.equal(fp.state.subs[A.ref].cancel_at_cycle_end, 1);
  assert.equal((await mand(db, A.ref)).status, 'cancel_requested'); assert.equal((await mand(db, A.ref)).reconcile_required, false);
  const [ea] = await ev(db, A.ref, 'admin_cancel'); assert.equal(ea.detail.admin, ADMIN); assert.equal(ea.detail.outcome, 'cancelled'); assert.equal(ea.detail.reason, WHY);
  assert.equal((await db.q(`select auto_renew_status from user_subscriptions where user_id=$1`, [A.u]))[0].auto_renew_status, false);
  // the provider fails: the mandate stays open, retry works
  fp.state.cancelFailures = 2;                                                                                  // both the cycle-end request and the read-back fail the cancel
  r = await act(w, B.ref, 'cancel'); assert.equal(r.status, 502); assert.equal((await mand(db, B.ref)).status, 'unverified');
  assert.equal((await ev(db, B.ref, 'admin_cancel'))[0].detail.outcome, 'provider_error');
  fp.state.cancelFailures = 0; r = await act(w, B.ref, 'cancel'); assert.equal(r.status, 200); assert.equal((await mand(db, B.ref)).status, 'cancel_requested');
  // not found at the provider: NOT treated as cancelled
  r = await act(w, C.ref, 'cancel'); assert.equal(r.status, 409); assert.equal(r.body.error, 'not_found_at_provider');
  const mc = await mand(db, C.ref); assert.equal(mc.status, 'unverified'); assert.equal(mc.provider_status, 'not_found');
  await db.close();
});

test('M8. a reason of at least 10 characters is mandatory; a malformed reference, unknown action or unknown mandate does nothing', async () => {
  const { db, fp, w, accts } = await setup(1); const { ref } = accts[0];
  fp.state.subs[ref] = { id: ref, status: 'active' }; fp.state.calls.length = 0;
  for (const reason of [undefined, '', 'short', '         ']) for (const action of ['verify', 'cancel', 'resolve_not_found']) {
    const r = await act(w, ref, action, { reason }); assert.equal(r.status, 400); assert.equal(r.body.error, 'reason_required');
  }
  assert.equal((await act(w, 'sub_x', 'verify')).status, 400); assert.equal((await act(w, "sub_x'; drop table payment_mandates;--", 'verify')).status, 400); assert.equal((await act(w, ref, 'delete')).status, 400);
  assert.equal((await act(w, 'sub_Unknown0000000', 'verify')).status, 404);
  assert.equal(fp.state.calls.filter((c) => c[1] === `/subscriptions/${ref}`).length, 0, 'no provider call was made for a rejected request');
  assert.equal((await mand(db, ref)).status, 'unverified'); assert.equal((await db.q(`select count(*)::int n from payment_mandate_events where event like 'admin\\_%'`))[0].n, 0, 'a rejected request leaves no mandate event (an unknown mandate has none to attach to)');
  await assert.rejects(db.rpc('ccu_mandate_admin_record', { p_ref: ref, p_admin: '', p_reason: WHY, p_action: 'verify', p_outcome: 'verified', p_provider_status: 'active', p_http: 200, p_response: {} }), /administrator identity required/);
  await assert.rejects(db.rpc('ccu_mandate_admin_record', { p_ref: ref, p_admin: ADMIN, p_reason: 'short', p_action: 'verify', p_outcome: 'verified', p_provider_status: 'active', p_http: 200, p_response: {} }), /reason/);
  assert.equal((await mand(db, ref)).status, 'unverified', 'the database itself refuses to mark a mandate active without a reason or an administrator');
  await db.close();
});

test('M9. nothing silently becomes active: the migration, a rerun, and a failed or empty provider answer all leave unverified mandates unverified', async () => {
  const { db, fp, w, accts } = await setup(2);
  await run(db); await run(db);
  for (const a of accts) { const m = await mand(db, a.ref); assert.equal(m.status, 'unverified'); assert.equal(m.reconcile_required, true); }
  fp.state.subs[accts[0].ref] = { id: accts[0].ref, status: '' };                                               // an answer with no status
  const r = await act(w, accts[0].ref, 'verify'); assert.equal((await mand(db, accts[0].ref)).status, 'unverified');
  assert.ok(!(await db.q(`select 1 from payment_mandates where status='active'`)).length, 'no mandate is active');
  await db.close();
});

test('M10. the audit trail lists each administrator action with who, what, why and the outcome', async () => {
  const { db, fp, w, accts } = await setup(2);
  fp.state.subs[accts[0].ref] = { id: accts[0].ref, status: 'active' };
  await act(w, accts[0].ref, 'verify', { admin: 'one@ccu.example' }); await act(w, accts[1].ref, 'verify', { admin: 'two@ccu.example', reason: 'Second administrator checking this one' });
  const a = (await w.flow.adminAuditRecent(w.deps)).body.audit;
  assert.equal(a.length >= 2, true);
  const mine = a.filter((x) => x.action === 'admin_mandate_verify');
  assert.deepEqual(mine.map((x) => [x.actor, x.target, x.reason]).sort(), [['one@ccu.example', accts[0].ref, WHY], ['two@ccu.example', accts[1].ref, 'Second administrator checking this one']].sort());
  assert.ok(mine.every((x) => x.outcome), 'every entry carries its outcome');
  await db.close();
});

test('M11. Razorpay\'s documented error shapes: an unknown subscription id is HTTP 400 "The id provided does not exist" (a 404 means the same); either is "not found", never "cancelled" and never "unreachable"; an already-cancelled subscription is confirmed by reading it', async () => {
  for (const status of [400, 404]) {
    const { db, fp, w, accts } = await setup(3);
    const [U, K, E] = accts; fp.state.notFoundStatus = status;
    // verify: not found at the provider
    let r = await act(w, U.ref, 'verify'); assert.equal(r.status, 200); assert.equal(r.body.outcome, 'not_found', 'HTTP ' + status);
    assert.equal((await mand(db, U.ref)).provider_status, 'not_found'); assert.equal((await mand(db, U.ref)).status, 'unverified');
    // cancel of an id the provider does not know: reported as not found, the mandate is NOT closed
    r = await act(w, U.ref, 'cancel'); assert.equal(r.status, 409); assert.equal(r.body.error, 'not_found_at_provider');
    assert.equal((await mand(db, U.ref)).status, 'unverified');
    // reconciliation: not found is recorded for the administrator, not retried forever as "unreachable"
    const rec = await w.flow.reconcileMandates(w.deps, { limit: 10, actor: 'test' }); const mine = (rec.out ?? rec).find((x) => x.ref === U.ref);
    assert.equal(mine.result, 'not_found_at_provider', 'HTTP ' + status);
    // a subscription Razorpay already cancelled: "Subscription is not cancellable in cancelled status." (400) on cancel, so the status is read back and confirmed
    fp.state.subs[K.ref] = { id: K.ref, status: 'cancelled' };
    r = await act(w, K.ref, 'cancel'); assert.equal(r.status, 200); assert.equal((await mand(db, K.ref)).status, 'cancelled');
    assert.ok(fp.state.calls.some((c) => c[0] === 'POST' && c[1] === `/subscriptions/${K.ref}/cancel`));
    // a subscription with no billing cycle yet ("no billing cycle is going on", 400 on cycle-end cancel): cancelled immediately, nothing was charged
    fp.state.subs[E.ref] = { id: E.ref, status: 'authenticated' };
    r = await act(w, E.ref, 'cancel'); assert.equal(r.status, 200); assert.equal(fp.state.subs[E.ref].status, 'cancelled');
    await db.close();
  }
});
