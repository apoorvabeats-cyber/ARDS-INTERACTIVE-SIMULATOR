// PR #59 correction review: trial accounting under bad networks and several sessions, and who may obtain premium file links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTrial, heartbeat, pauseTrial, trialLive, MAX_CREDIT, LIVE_WITHIN } from './trial.mjs';
import { assetAccess } from './assets.mjs';
import { resolveEntitlement } from './entitlement.mjs';

const T0 = Date.parse('2026-12-10T10:00:00Z'), LIMIT = 900, S = 1000;
const at = (sec) => T0 + sec * S;
const cfg = { beta_program_active: true, beta_access_mode: 'open', plan_price_paise: 58000, trial_seconds: 900, grace_days: 3, plan_period_days: 30 };
const entFor = (row, now, extra = {}) => resolveEntitlement({ now, config: cfg, beta: null, subscriptions: [], trial: row, ledgerSeconds: 0, ...extra });

/* ---------------------------------------------------------------- accounting */
test('a silent stretch (dead network, closed laptop) is credited at most one cap, never the whole gap', () => {
  let r = startTrial(null, { now: at(0), sessionId: 'a', limit: LIMIT, userId: 'u' }).row;
  r = heartbeat(r, { now: at(600), sessionId: 'a', limit: LIMIT }).row;       // ten minutes without a beat
  assert.equal(r.seconds_used, MAX_CREDIT);
});
test('REVIEW: the cap under-charges a long silence; so a silent page must not be usable (client lock) and cannot fetch files (trialLive)', () => {
  // 20 beats, each 10 minutes apart: the server charges 20 x 45 s = 900 s for 200 minutes of wall-clock time. That is the loophole the cap leaves,
  // which is why the page locks itself after 50 s without an answer and why file links need a live trial (next tests).
  let r = startTrial(null, { now: at(0), sessionId: 'a', limit: LIMIT, userId: 'u' }).row, t = 0;
  for (let i = 0; i < 25 && r.trial_status === 'running'; i++) { t += 600; r = heartbeat(r, { now: at(t), sessionId: 'a', limit: LIMIT }).row; }
  assert.equal(r.trial_status, 'expired'); assert.equal(r.seconds_used, 900);
  // between those sparse beats the trial is NOT live, so no premium link can be issued in the gaps
  let q = startTrial(null, { now: at(0), sessionId: 'a', limit: LIMIT, userId: 'u' }).row;
  q = heartbeat(q, { now: at(600), sessionId: 'a', limit: LIMIT }).row;
  assert.equal(trialLive(q, { now: at(600 + 5), limit: LIMIT }), true, 'right after a beat');
  assert.equal(trialLive(q, { now: at(600 + LIVE_WITHIN + 1), limit: LIMIT }), false, 'a minute after the last beat');
});
test('the balance never goes down and never exceeds the limit, whatever the order of events', () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let run = 0; run < 200; run++) {
    let row = null, t = 0, prev = 0, firstStart = null;
    for (let i = 0; i < 60; i++) {
      t += Math.floor(rnd() * 120); const sid = rnd() < 0.5 ? 'a' : 'b', op = rnd();
      const arg = { now: at(t), sessionId: sid, limit: LIMIT, userId: 'u' };
      const res = op < 0.3 ? startTrial(row, arg) : op < 0.8 ? heartbeat(row, arg) : pauseTrial(row, arg);
      if (res.row) { if (firstStart === null && res.row.trial_started_at) firstStart = t; row = res.row; }
      if (row) {
        assert.ok(row.seconds_used >= prev, 'never decreases'); assert.ok(row.seconds_used <= LIMIT, 'never above the limit');
        if (firstStart !== null) assert.ok(row.seconds_used <= t - firstStart + 1, 'never more than real elapsed time: no double deduction');
        prev = row.seconds_used;
      }
    }
  }
});
test('the same beat delivered twice credits nothing the second time', () => {
  let r = startTrial(null, { now: at(0), sessionId: 'a', limit: LIMIT, userId: 'u' }).row;
  r = heartbeat(r, { now: at(15), sessionId: 'a', limit: LIMIT }).row; const used = r.seconds_used;
  const again = heartbeat(r, { now: at(15), sessionId: 'a', limit: LIMIT });
  assert.equal(again.row.seconds_used, used); assert.equal(again.credited, 0);
});
test('a stale session cannot beat, pause or overwrite a newer session', () => {
  let r = startTrial(null, { now: at(0), sessionId: 'old', limit: LIMIT, userId: 'u' }).row;
  r = startTrial(r, { now: at(20), sessionId: 'new', limit: LIMIT, userId: 'u' }).row;       // takeover from another device
  assert.equal(r.active_session_id, 'new'); const used = r.seconds_used;
  assert.equal(heartbeat(r, { now: at(30), sessionId: 'old', limit: LIMIT }).error, 'session_superseded');
  const p = pauseTrial(r, { now: at(31), sessionId: 'old', limit: LIMIT }); assert.equal(p.ignored, true);
  assert.equal(r.trial_status, 'running'); assert.equal(r.seconds_used, used);
});
test('the old session is charged for its own time once, the new one starts from its own clock', () => {
  let r = startTrial(null, { now: at(0), sessionId: 'old', limit: LIMIT, userId: 'u' }).row;
  r = heartbeat(r, { now: at(15), sessionId: 'old', limit: LIMIT }).row;                    // 15 s
  r = startTrial(r, { now: at(30), sessionId: 'new', limit: LIMIT, userId: 'u' }).row;      // +15 s for the old slice
  r = heartbeat(r, { now: at(45), sessionId: 'new', limit: LIMIT }).row;                    // +15 s
  assert.equal(r.seconds_used, 45);
});
test('refresh, sign out, background and close keep the balance; a new start continues from it', () => {
  let r = startTrial(null, { now: at(0), sessionId: 'a', limit: LIMIT, userId: 'u' }).row;
  r = pauseTrial(r, { now: at(100), sessionId: 'a', limit: LIMIT }).row;                    // closed after 100 s (credit capped at one beat gap)
  const kept = r.seconds_used; assert.ok(kept > 0 && kept <= 100);
  r = startTrial(r, { now: at(5000), sessionId: 'b', limit: LIMIT, userId: 'u' }).row;     // next login, much later: the hours in between are not charged
  assert.equal(r.seconds_used, kept);
});
test('the trial cannot be reset: an expired row stays expired for any session and any start', () => {
  const row = { user_id: 'u', trial_status: 'expired', trial_started_at: iso(0), seconds_used: 900, active_session_id: null, last_heartbeat_at: iso(0), version: 5 };
  for (const sid of ['a', 'b', 'c']) { const r = startTrial(row, { now: at(99999), sessionId: sid, limit: LIMIT, userId: 'u' }); assert.equal(r.error, 'expired'); assert.equal(r.row.seconds_used, 900); }
});
function iso(sec) { return new Date(at(sec)).toISOString(); }

/* ---------------------------------------------------------------- live trial and premium file links */
const live = () => { let r = startTrial(null, { now: at(0), sessionId: 'a', limit: LIMIT, userId: 'u' }).row; return heartbeat(r, { now: at(15), sessionId: 'a', limit: LIMIT }).row; };
test('file links: paid and beta accounts get them; nobody else without a live trial', () => {
  const sub = { verification_status: 'verified', subscription_status: 'active', expiry_date: iso(86400), platform: 'web', auto_renew_status: false, mandate_status: 'none' };
  assert.equal(assetAccess(entFor(null, at(20), { subscriptions: [sub] }), null, at(20)).ok, true);
  assert.equal(assetAccess(entFor(null, at(20), { beta: { access_status: 'approved', beta_selected: false } }), null, at(20)).ok, true);
});
test('file links: a trial that has not started gets none', () => {
  const v = assetAccess(entFor(null, at(20)), null, at(20)); assert.equal(v.ok, false); assert.equal(v.error, 'trial_not_running'); assert.equal(v.status, 403);
});
test('file links: a running trial with a recent beat gets them', () => assert.equal(assetAccess(entFor(live(), at(20)), live(), at(20)).ok, true));
test('file links: a paused or silent trial gets none', () => {
  const paused = pauseTrial(live(), { now: at(20), sessionId: 'a', limit: LIMIT }).row;
  assert.equal(assetAccess(entFor(paused, at(21)), paused, at(21)).ok, false);
  assert.equal(assetAccess(entFor(live(), at(500)), live(), at(500)).ok, false, 'no beat for minutes');
});
test('file links: expired trial and no subscription get 402, and so does a lapsed subscriber', () => {
  const expired = { user_id: 'u', trial_status: 'expired', seconds_used: 900, active_session_id: null, last_heartbeat_at: iso(0), trial_started_at: iso(0) };
  const v = assetAccess(entFor(expired, at(20)), expired, at(20)); assert.deepEqual([v.ok, v.status, v.error], [false, 402, 'subscription_required']);
  const old = { verification_status: 'verified', subscription_status: 'active', expiry_date: iso(-10 * 86400), platform: 'web', auto_renew_status: false, mandate_status: 'none' };
  assert.equal(assetAccess(entFor(expired, at(20), { subscriptions: [old] }), expired, at(20)).ok, false);
});
test('file links: beta closed and not subscribed gets none', () => {
  const closed = { ...cfg, beta_program_active: false };
  const e = resolveEntitlement({ now: at(20), config: closed, beta: { access_status: 'approved', beta_selected: false }, subscriptions: [], trial: { user_id: 'u', trial_status: 'expired', seconds_used: 900, trial_started_at: iso(0) }, ledgerSeconds: 0 });
  assert.equal(assetAccess(e, null, at(20)).ok, false);
});

/* ---------------------------------------------------------------- store product ids */
import { mapGoogle, mapApple, STORE_PRODUCT } from './stores.mjs';
test('store product ids: Google needs lowercase, so ccu_monthly matches; a different product is ignored', () => {
  assert.equal(STORE_PRODUCT, 'ccu_monthly');
  const g = (id) => ({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: id, expiryTime: new Date(at(86400)).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }], externalAccountIdentifiers: { obfuscatedExternalAccountId: 'acct' } });
  assert.equal(mapGoogle(g('ccu_monthly'), { expectedAccountId: 'acct' }).type, 'payment_captured');
  assert.equal(mapGoogle(g('ccu_monthly'), { expectedAccountId: 'acct' }).productId, 'ccu_monthly');
  assert.equal(mapGoogle(g('something_else'), { expectedAccountId: 'acct' }).type, 'ignore');
  const a = (id) => ({ productId: id, transactionId: '1', originalTransactionId: '1', expiresDate: at(86400), appAccountToken: 'ABC' });
  assert.equal(mapApple(a('ccu_monthly'), null, { expectedAccountToken: 'abc', now: at(0) }).type, 'payment_captured');
  assert.equal(mapApple(a('other'), null, { expectedAccountToken: 'abc', now: at(0) }).type, 'ignore');
});
