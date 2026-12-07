// F-G (staging_10) validation. Scenario generator (seeded) compares the CURRENT function (copied byte for byte), the PROPOSED function and the read-only impact query.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb, stopServer } from './harness.mjs';
import { addMonth } from './support.mjs';
after(stopServer);
const ORIG = readFileSync(new URL('./fixtures-ccu-replay-web-baseline.txt', import.meta.url), 'utf8');
const IMPACT = readFileSync(new URL('../../supabase/sql/ccu-replay-order-fg-impact.sql', import.meta.url), 'utf8').split('-- QUERY 2')[1];
const iso = (d) => (d == null ? null : new Date(d).toISOString().slice(0, 16));
const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const perms = (a) => a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
async function prep(db) { await db.q(`create function public.ccu_replay_web_old(p_user uuid) returns timestamptz language plpgsql set search_path = public as $$${ORIG}$$`); }
let seq = 0;
async function settle(db, u, k, c) {      // one payment with the given provider cycle (null = none), settled now
  const id = 'pay_' + (++seq), ord = 'order_' + seq;
  await db.rpc('ccu_settle_payment', { p_user: u, p_gateway: 'razorpay', p_payment_id: id, p_order_ref: ord, p_amount: 58000, p_method: 'upi', p_kind: 'order', p_provider_start: c ? c.start : null, p_provider_end: c ? c.end : null, p_key_mode: 'live' });
  return id;
}
const cycleOf = (type, start) => ({ valid: { start, end: addMonth(start) }, missing: null, noend: { start, end: null }, inverted: { start, end: start - 864e5 }, future: { start: Date.now() + 2 * 864e5, end: addMonth(Date.now() + 2 * 864e5) } })[type];
const asIso = (c) => (c ? { start: c.start == null ? null : new Date(c.start).toISOString(), end: c.end == null ? null : new Date(c.end).toISOString() } : null);
const both = async (db, u) => ({ old: (await db.q(`select public.ccu_replay_web_old($1) v`, [u]))[0].v, nw: (await db.q(`select public.ccu_replay_web($1) v`, [u]))[0].v });
const ms = (d) => (d == null ? null : +d);

test('FG-5. all six settlement orders of three cycles: proposed = fair end in every order; current over-grants in the 5 out-of-order ones; in order they agree', async () => {
  const db = await freshDb(); await prep(db); const n = new Date(); const t0 = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 3, n.getUTCDate(), 10); const st = [t0, addMonth(t0), addMonth(addMonth(t0))]; const fair = addMonth(st[2]);
  let changed = 0;
  for (const o of perms([0, 1, 2])) {
    const u = await db.user(); for (const k of o) await settle(db, u, k, asIso(cycleOf('valid', st[k])));
    const r = await both(db, u); assert.equal(ms(r.nw), fair, `order ${o}: proposed ${iso(r.nw)} fair ${iso(fair)}`);
    if (ms(r.old) !== ms(r.nw)) changed++; else assert.ok(o.join() === '0,1,2' || ms(r.old) === fair);
    if (o.join() === '0,1,2') assert.equal(ms(r.old), ms(r.nw), 'in order: unchanged');
  }
  assert.equal(changed, 5, 'the 5 out-of-order orders are the ones that change'); await db.close();
});

test('FG-6. missing, partial, inverted and future-dated provider cycles fall back to settlement time: identical to the CURRENT function in every settlement order', async () => {
  const db = await freshDb(); await prep(db); const n = new Date(); const t0 = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 2, n.getUTCDate(), 10); const st = [t0, addMonth(t0)];
  for (const type of ['missing', 'noend', 'inverted', 'future']) for (const o of [[0, 1], [1, 0]]) {
    const u = await db.user(); for (const k of o) await settle(db, u, k, asIso(cycleOf(type, st[k])));
    const r = await both(db, u); assert.equal(ms(r.nw), ms(r.old), `${type} order ${o}: proposed ${iso(r.nw)} current ${iso(r.old)}`);
  }
  await db.close();
});

test('FG-7. duplicates: the same payment settled again changes nothing; two different payments carrying the identical cycle give the same result in either order; repeating the replay is stable', async () => {
  const db = await freshDb(); await prep(db); const n = new Date(); const t0 = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, n.getUTCDate(), 10); const c = asIso({ start: t0, end: addMonth(t0) });
  const u = await db.user(); const id = await settle(db, u, 0, c);
  const first = (await both(db, u)).nw;
  const again = await db.rpc('ccu_settle_payment', { p_user: u, p_gateway: 'razorpay', p_payment_id: id, p_order_ref: 'order_' + seq, p_amount: 58000, p_method: 'upi', p_kind: 'order', p_provider_start: c.start, p_provider_end: c.end, p_key_mode: 'live' });
  assert.equal(again.status, 'duplicate'); assert.equal((await db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]))[0].n, 1); assert.equal(ms((await both(db, u)).nw), ms(first));
  const ends = [];
  for (const o of [[0, 1], [1, 0]]) { const v = await db.user(); for (const k of o) await settle(db, v, k, c); const r = await both(db, v); ends.push(ms(r.nw)); assert.equal(ms(r.nw), ms(r.old), 'identical cycles: the order cannot matter, so no change versus current'); }
  assert.equal(ends[0], ends[1]); const w = await db.user(); await settle(db, w, 0, c); await settle(db, w, 1, c); const a = ms((await both(db, w)).nw), b = ms((await both(db, w)).nw); assert.equal(a, b);
  await db.close();
});

test('FG-8. 400 seeded random accounts (cycle types, settlement orders, floors, legacy rows): invariants, and the read-only impact query agrees with both functions for every account', async () => {
  const db = await freshDb(); await prep(db); const R = rng(20261207); const types = ['valid', 'valid', 'valid', 'missing', 'noend', 'inverted', 'future'];
  const diag = { n: 0, oldOver: 0, newOver: 0, oldUnder: 0, newUnder: 0, newWorse: 0, newBetter: 0, same: 0, newOverIntroduced: 0, newUnderIntroduced: 0, ex: [] };
  const stats = { accounts: 0, changed: 0, allValidOutOfOrder: 0, mixedChanged: 0, increased: 0, floors: 0 };
  for (let i = 0; i < 400; i++) {
    const nPay = 1 + Math.floor(R() * 4), nowD = new Date(); const t0 = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth() - nPay, nowD.getUTCDate(), 10);
    const st = []; let t = t0; for (let k = 0; k < nPay; k++) { st.push(t); t = addMonth(t); }
    const ty = st.map(() => types[Math.floor(R() * types.length)]); const order = perms([...st.keys()])[Math.floor(R() * perms([...st.keys()]).length)];
    const u = await db.user(); const ids = {}; for (const k of order) ids[k] = await settle(db, u, k, asIso(cycleOf(ty[k], st[k])));
    if (R() < 0.15) { stats.floors++; await db.q(`insert into entitlement_floors (user_id, account_ref, paid_through, reason) values ($1,$1,$2,'fuzz')`, [u, new Date(Date.now() + (R() * 50 - 10) * 864e5).toISOString()]); for (const k of order) if (R() < 0.5) await db.q(`update payment_periods set legacy=true where payment_id=$1`, [ids[k]]); }
    const r = await both(db, u); const again = await both(db, u); assert.equal(ms(again.nw), ms(r.nw), 'deterministic');
    const allValid = ty.every((x) => x === 'valid'), noneValid = ty.every((x) => x !== 'valid'), inOrder = order.every((k, j) => j === 0 || order[j - 1] < k);
    stats.accounts++; if (ms(r.old) !== ms(r.nw)) { stats.changed++; if (ms(r.nw) > ms(r.old)) stats.increased++; }
    const hasFloor = (await db.q(`select 1 from entitlement_floors where user_id=$1`, [u])).length > 0;
    if (!hasFloor) { const fair = addMonth(st[nPay - 1]), dO = ms(r.old) - fair, dN = ms(r.nw) - fair; diag.n++; if (dO > 0) diag.oldOver++; if (dN > 0) diag.newOver++; if (dO < 0) diag.oldUnder++; if (dN < 0) diag.newUnder++; if (Math.abs(dN) > Math.abs(dO)) { diag.newWorse++; if (diag.ex.length < 4) diag.ex.push({ ty: ty.join('/'), order: order.join(''), oldD: Math.round(dO / 864e5), newD: Math.round(dN / 864e5) }); } else if (Math.abs(dN) < Math.abs(dO)) diag.newBetter++; else diag.same++; if (dN > 0 && dO <= 0) diag.newOverIntroduced++; if (dN < 0 && dO >= 0) diag.newUnderIntroduced++; }
    if (noneValid) assert.equal(ms(r.nw), ms(r.old), `no valid cycle must equal current (${ty} ${order})`);
    if (allValid && inOrder) assert.equal(ms(r.nw), ms(r.old), 'in-order renewals unchanged');
    if (allValid && !hasFloor) { assert.equal(ms(r.nw), addMonth(st[nPay - 1]), `all valid: fair end in any order (${order})`); if (!inOrder) stats.allValidOutOfOrder++; }
    if (!allValid) assert.equal(ms(r.nw), ms(r.old), `an account with any payment lacking a plausible cycle is replayed exactly as today (${ty} ${order})`);
    if (!allValid && !noneValid && ms(r.old) !== ms(r.nw)) stats.mixedChanged++;
    if (ms(r.old) !== ms(r.nw)) assert.ok(allValid && !inOrder, 'a change needs all-valid cycles AND out-of-order settlement');
  }
  // the impact query, once for every account in the database, against the two functions
  const rows = await db.q(IMPACT.slice(IMPACT.indexOf('with recursive')).replace(/;\s*$/, ''));
  assert.equal(rows.length, stats.accounts, 'one row per account');
  let wc = 0; for (const x of rows) { const r = await both(db, x.user_id); assert.equal(ms(x.current_replay_expiry), ms(r.old), 'impact query current == current function'); assert.equal(ms(x.proposed_replay_expiry), ms(r.nw), 'impact query proposed == proposed function'); if (x.verdict.startsWith('WILL')) wc++; assert.equal(x.verdict.startsWith('WILL'), ms(r.old) !== ms(r.nw)); }
  console.log('# FG-8 diag ' + JSON.stringify(diag)); console.log('# FG-8 stats ' + JSON.stringify({ ...stats, impactWillChange: wc })); assert.equal(wc, stats.changed);
  await db.close();
});

test('FG-9. the migration and its rollback: guard refuses a second run, rollback restores the original body byte for byte, owner/ACL/search_path never change, and nothing is written to any table', async () => {
  const db = await freshDb('ccu_template'); const MIG = readFileSync(new URL('../../supabase/sql/ccu-replay-order-fg.sql', import.meta.url), 'utf8'), RB = readFileSync(new URL('../../supabase/sql/ccu-replay-order-fg-rollback.sql', import.meta.url), 'utf8');
  const { createHash } = await import('node:crypto'); const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
  const fn = async () => (await db.q(`select prosrc, proowner::regrole::text o, proacl::text acl, proconfig cfg, prosecdef sd from pg_proc where proname='ccu_replay_web' and pronamespace='public'::regnamespace`))[0];
  const tables = async () => JSON.stringify(await db.q(`select (select count(*) from payment_periods) a, (select count(*) from payment_transactions) b, (select count(*) from user_subscriptions) c, (select count(*) from access_audit_log) d`));
  const f0 = await fn(), t0 = await tables(); assert.equal(sha(f0.prosrc), '0479fd51259fcdb9baa65932b485162bf0c7be79017c55b60c8eb7887ac70463');
  await db.pool.query(MIG); const f1 = await fn(); assert.notEqual(sha(f1.prosrc), sha(f0.prosrc)); assert.deepEqual([f1.o, f1.acl, f1.cfg, f1.sd], [f0.o, f0.acl, f0.cfg, f0.sd]); assert.equal(await tables(), t0, 'no table touched');
  await assert.rejects(() => db.pool.query(MIG), /not the expected version/); assert.equal(sha((await fn()).prosrc), sha(f1.prosrc), 'a refused run changes nothing');
  await db.pool.query(RB); const f2 = await fn(); assert.equal(sha(f2.prosrc), sha(f0.prosrc), 'rollback restores the original body exactly'); assert.deepEqual([f2.o, f2.acl, f2.cfg, f2.sd], [f0.o, f0.acl, f0.cfg, f0.sd]); assert.equal(await tables(), t0);
  await assert.rejects(() => db.pool.query(RB), /not the F-G version/);
  // a different deployed body is refused (someone changed the function): nothing is replaced
  await db.q(`create or replace function public.ccu_replay_web(p_user uuid) returns timestamptz language plpgsql set search_path = public as $$ begin return null; end $$`);
  await assert.rejects(() => db.pool.query(MIG), /not the expected version/); assert.match((await fn()).prosrc, /return null/);
  await db.close();
});
