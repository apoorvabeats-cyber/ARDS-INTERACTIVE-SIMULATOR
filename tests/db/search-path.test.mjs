// search_path hardening (staging_11) of ccu_lock_user(uuid) and ccu_add_month(timestamptz).
// Real PostgreSQL + the real migrations (F-C helper ACLs applied as on staging). The fix and its rollback are applied inside each test, on the database WITHOUT the hardening migrations, so before/after can be compared.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb as freshDbRaw, stopServer, SIGNUP_FN } from './harness.mjs';
const freshDb = async () => { const db = await freshDbRaw('ccu_template'); await db.q(SIGNUP_FN); return db; };       // without the hardening migrations; F-C needs the sign-up function
after(stopServer);

const FIX = readFileSync(new URL('../../supabase/sql/ccu-search-path-fix.sql', import.meta.url), 'utf8');
const RB = readFileSync(new URL('../../supabase/sql/ccu-search-path-fix-rollback.sql', import.meta.url), 'utf8');
const FC = readFileSync(new URL('../../supabase/sql/ccu-helper-function-privileges.sql', import.meta.url), 'utf8');
const TARGET = 'search_path=pg_catalog, pg_temp';
const U = '11111111-1111-1111-1111-111111111111', U2 = '22222222-2222-2222-2222-222222222222';
const cfg = (db) => db.q(`select proname, proconfig::text cfg from pg_proc where pronamespace='public'::regnamespace and proname in ('ccu_lock_user','ccu_add_month') order by 1`);
const snapshot = (db) => db.q(`select p.oid::regprocedure::text sig, pg_get_userbyid(p.proowner) owner, p.proacl::text acl, p.provolatile v, p.prosecdef sd, md5(p.prosrc) src, p.proconfig::text cfg from pg_proc p where p.pronamespace='public'::regnamespace order by 1`);
async function fresh(withFC = true) { const db = await freshDb(); if (withFC) await db.q(FC); return db; }

/** The hostile setup: a schema the attacker can write to, holding look-alikes of everything the two bodies call, and a session path that lists pg_catalog AFTER it. */
async function hostile(db) {
  await db.q(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'shadower') then create role shadower nologin; end if; end $$; create schema evil; grant usage, create on schema evil to shadower; grant execute on function public.ccu_lock_user(uuid), public.ccu_add_month(timestamptz) to shadower`);
  await db.q(`
    create function evil.fake_plus(timestamp, interval) returns timestamp language sql as $$ select $1 $$;
    create operator evil.+ (leftarg = timestamp, rightarg = interval, function = evil.fake_plus);
    create function evil.hashtextextended(text, bigint) returns bigint language sql as $$ select 0::bigint $$;
    create function evil.pg_advisory_xact_lock(bigint) returns void language sql as $$ select $$;
    alter schema evil owner to shadower; alter function evil.fake_plus(timestamp, interval) owner to shadower; alter function evil.hashtextextended(text, bigint) owner to shadower; alter function evil.pg_advisory_xact_lock(bigint) owner to shadower;`);
}
/** One connection, as the attacker, with the hostile path. Returns what the two functions did. */
async function attack(db) {
  const c = await db.pool.connect();
  try {
    await c.query(`set role shadower`); await c.query(`set search_path = evil, pg_catalog`);
    const month = (await c.query(`select public.ccu_add_month('2027-01-31 10:00:00+00'::timestamptz) m`)).rows[0].m.toISOString();
    await c.query('begin'); await c.query(`select public.ccu_lock_user($1)`, [U]);
    const locks = Number((await c.query(`select count(*) n from pg_locks where locktype='advisory' and pid = pg_backend_pid()`)).rows[0].n);
    const key = (await c.query(`select classid, objid from pg_locks where locktype='advisory' and pid = pg_backend_pid()`)).rows.map((r) => r.classid + ':' + r.objid);
    await c.query('rollback');
    return { month, locks, key };
  } finally { await c.query('rollback').catch(() => {}); await c.query('reset role').catch(() => {}); await c.query('reset search_path').catch(() => {}); c.release(); }
}

test('SP-1. BEFORE (the finding): neither function has a fixed search_path; both bodies call only pg_catalog objects', async () => {
  const db = await fresh();
  assert.deepEqual(await cfg(db), [{ proname: 'ccu_add_month', cfg: null }, { proname: 'ccu_lock_user', cfg: null }]);
  // schema qualification: with an EMPTY search_path (only pg_catalog is implicit) both still work, so no body line needs public or any other schema
  const c = await db.pool.connect();
  try {
    await c.query(`set search_path = ''`);
    assert.equal((await c.query(`select public.ccu_add_month('2028-01-31 00:00:00+00'::timestamptz) m`)).rows[0].m.toISOString(), '2028-02-29T00:00:00.000Z');
    await c.query('begin'); await c.query(`select public.ccu_lock_user($1)`, [U]); await c.query('rollback');
  } finally { await c.query('reset search_path'); c.release(); }
  // the dependencies recorded for the bodies: none (SQL-function bodies keep no dependency rows), so the check above is the evidence
  const deps = await db.q(`select count(*) n from pg_depend d where d.objid in ('public.ccu_lock_user(uuid)'::regprocedure, 'public.ccu_add_month(timestamptz)'::regprocedure) and d.refclassid = 'pg_class'::regclass`);
  assert.equal(deps[0].n, '0', 'no table or view is referenced');
  await db.close();
});

test('SP-2. BEFORE: with a hostile schema ahead of pg_catalog the two functions can be made to misbehave (the exploit the fix closes)', async () => {
  const db = await fresh(); await hostile(db);
  const r = await attack(db);
  assert.equal(r.month, '2027-01-31T10:00:00.000Z', 'ccu_add_month returned its input: the + operator was shadowed (should be 2027-02-28)');
  assert.equal(r.locks, 0, 'ccu_lock_user took NO lock: pg_advisory_xact_lock was shadowed by a no-op');
  await db.close();
});

test('SP-3. BEFORE: a temporary type named text breaks ccu_lock_user in that session (temporary schema is searched first for types); only the caller\'s own session is affected', async () => {
  const db = await fresh();
  const c = await db.pool.connect();
  try {
    await c.query(`create type pg_temp.text as (x int)`);
    await assert.rejects(c.query(`select public.ccu_lock_user($1)`, [U]), /cannot cast type uuid to text/);
  } finally { await c.query('discard all').catch(() => {}); c.release(); }
  await db.close();
});

test('SP-4. CONTROL: under the default path (pg_catalog implicit, first) the same shadows do nothing, so the exposure needs a caller that controls its own search_path', async () => {
  const db = await fresh(); await hostile(db);
  const c = await db.pool.connect();
  try {
    await c.query(`set role shadower`); await c.query(`set search_path = evil, public`);        // evil first, pg_catalog NOT listed: it is searched first anyway
    assert.equal((await c.query(`select public.ccu_add_month('2027-01-31 10:00:00+00'::timestamptz) m`)).rows[0].m.toISOString(), '2027-02-28T10:00:00.000Z');
    await c.query('begin'); await c.query(`select public.ccu_lock_user($1)`, [U]);
    assert.equal(Number((await c.query(`select count(*) n from pg_locks where locktype='advisory' and pid = pg_backend_pid()`)).rows[0].n), 1);
    await c.query('rollback');
  } finally { await c.query('rollback').catch(() => {}); await c.query('reset role').catch(() => {}); await c.query('reset search_path').catch(() => {}); c.release(); }
  await db.close();
});

test('SP-5. AFTER the fix: both functions carry exactly search_path=pg_catalog, pg_temp, and the SP-2 and SP-3 attacks no longer work', async () => {
  const db = await fresh(); await hostile(db);
  const before = await attack(db);
  await db.q(FIX);
  assert.deepEqual(await cfg(db), [{ proname: 'ccu_add_month', cfg: `{"${TARGET}"}` }, { proname: 'ccu_lock_user', cfg: `{"${TARGET}"}` }]);
  const after = await attack(db);
  assert.equal(after.month, '2027-02-28T10:00:00.000Z', 'correct month end, not shadowed');
  assert.equal(after.locks, 1, 'the advisory lock is taken');
  const c = await db.pool.connect();
  try { await c.query(`create type pg_temp.text as (x int)`); await c.query('begin'); await c.query(`select public.ccu_lock_user($1)`, [U]); await c.query('rollback'); }
  finally { await c.query('rollback').catch(() => {}); await c.query('discard all').catch(() => {}); c.release(); }
  assert.notDeepEqual(before.key, after.key, 'sanity: the shadowed run did not take the real lock key');
  await db.close();
});

test('SP-6. the lock key and the month arithmetic are IDENTICAL before and after (2,000 timestamps incl. month ends and leap days; the exact advisory key for several users)', async () => {
  const db = await fresh();
  const ts = await db.q(`select array_agg(t order by t) a from (select '2024-01-01 00:00:00+00'::timestamptz + (g * interval '13 hours 7 minutes 11 seconds 123 milliseconds') t from generate_series(0, 1999) g) s`);
  const run = async () => (await db.q(`select md5(string_agg(public.ccu_add_month(t)::text, ',' order by t)) h from unnest($1::timestamptz[]) t`, [ts[0].a]))[0].h;
  const keyOf = async (u) => { const c = await db.pool.connect(); try { await c.query('begin'); await c.query(`select public.ccu_lock_user($1)`, [u]); const r = (await c.query(`select classid, objid from pg_locks where locktype='advisory' and pid = pg_backend_pid()`)).rows[0]; await c.query('rollback'); return r.classid + ':' + r.objid; } finally { c.release(); } };
  const users = [U, U2, '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'];
  const h0 = await run(); const k0 = []; for (const u of users) k0.push(await keyOf(u));
  await db.q(FIX);
  assert.equal(await run(), h0, 'every ccu_add_month result is unchanged');
  const k1 = []; for (const u of users) k1.push(await keyOf(u));
  assert.deepEqual(k1, k0, 'same lock keys, so old and new callers still exclude each other during a rollout');
  assert.equal(new Set(k1).size, users.length);
  await db.close();
});

test('SP-7. the lock still excludes: a second transaction for the same user waits, a different user does not', async () => {
  const db = await fresh(); await db.q(FIX);
  const a = await db.pool.connect(), b = await db.pool.connect(), c2 = await db.pool.connect();
  try {
    await a.query('begin'); await a.query(`select public.ccu_lock_user($1)`, [U]);
    await b.query('begin'); await b.query(`set local lock_timeout = '300ms'`);
    await assert.rejects(b.query(`select public.ccu_lock_user($1)`, [U]), (e) => e.code === '55P03');
    await b.query('rollback'); await c2.query('begin'); await c2.query(`select public.ccu_lock_user($1)`, [U2]); await c2.query('rollback');
    await a.query('rollback');
    await b.query('begin'); await b.query(`select public.ccu_lock_user($1)`, [U]); await b.query('rollback');
  } finally { for (const x of [a, b, c2]) { await x.query('rollback').catch(() => {}); x.release(); } }
  await db.close();
});

test('SP-8. owner, ACL (F-C: service_role only for both), volatility, security mode, bodies and EVERY other public function are unchanged by the fix', async () => {
  const db = await fresh();
  const s0 = await snapshot(db);
  const acl = (s, n) => s.find((x) => x.sig.startsWith(n)).acl;
  assert.match(acl(s0, 'ccu_add_month'), /^\{postgres=X\/postgres,service_role=X\/postgres\}$/, 'F-C ACL in place before');
  await db.q(FIX);
  const s1 = await snapshot(db);
  const diff = s1.filter((x, i) => JSON.stringify(x) !== JSON.stringify(s0[i])).map((x) => x.sig);
  assert.deepEqual(diff, ['ccu_add_month(timestamp with time zone)', 'ccu_lock_user(uuid)'], 'only the two functions differ');
  for (const n of ['ccu_add_month', 'ccu_lock_user']) {
    const a = s0.find((x) => x.sig.startsWith(n)), b = s1.find((x) => x.sig.startsWith(n));
    assert.deepEqual({ ...b, cfg: null }, { ...a, cfg: null }, n + ': only proconfig changed');
  }
  for (const role of ['anon', 'authenticated']) assert.deepEqual((await db.q(`select has_function_privilege('${role}','public.ccu_add_month(timestamptz)','execute') a, has_function_privilege('${role}','public.ccu_lock_user(uuid)','execute') b`))[0], { a: false, b: false });
  assert.deepEqual((await db.q(`select has_function_privilege('service_role','public.ccu_add_month(timestamptz)','execute') a, has_function_privilege('service_role','public.ccu_lock_user(uuid)','execute') b`))[0], { a: true, b: true });
  assert.equal((await db.q(`select count(*) n from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE' and p.oid in ('public.ccu_add_month(timestamptz)'::regprocedure, 'public.ccu_lock_user(uuid)'::regprocedure)`))[0].n, '0', 'PUBLIC still has no EXECUTE');
  await db.close();
});

test('SP-9. the fix also works (and keeps ACLs) on a database WITHOUT the F-C ACLs, and a second run changes nothing', async () => {
  const db = await fresh(false);
  const s0 = await snapshot(db); await db.q(FIX); const s1 = await snapshot(db); await db.q(FIX); const s2 = await snapshot(db);
  assert.deepEqual(s2, s1, 'idempotent');
  assert.deepEqual(s1.map((x) => x.acl), s0.map((x) => x.acl), 'ACLs untouched');
  await db.close();
});

test('SP-10. guard: a changed body, a different existing search_path or a missing function stops the migration and changes nothing', async () => {
  for (const [label, prep, msg] of [
    ['body changed', `create or replace function public.ccu_add_month(ts timestamptz) returns timestamptz language sql immutable as $$ select ts $$`, /different body/],
    ['other path already set', `alter function public.ccu_lock_user(uuid) set search_path = public`, /already has other settings/],
    ['function missing', `drop function public.ccu_lock_user(uuid) cascade`, /does not exist/],
  ]) {
    const db = await fresh(); await db.q(prep);
    const s0 = await snapshot(db);
    await assert.rejects(db.q(FIX), msg, label);
    assert.deepEqual(await snapshot(db), s0, label + ': nothing changed');
    await db.close();
  }
});

test('SP-11. rollback: restores the baseline exactly (no setting), keeps ACLs; refuses when the fix is not in place', async () => {
  const db = await fresh(); const s0 = await snapshot(db);
  await assert.rejects(db.q(RB), /does not carry the search_path/);
  await db.q(FIX); await db.q(RB);
  assert.deepEqual(await snapshot(db), s0, 'identical to the state before the fix');
  await db.close();
});

test('SP-12. every caller of the two functions already sets its own search_path (so the change only matters for direct calls), and there are at least ten of them', async () => {
  const dbA = await fresh(), dbB = await fresh(); await dbB.q(FIX);
  const callers = await dbA.q(`select p.proname from pg_proc p where p.pronamespace='public'::regnamespace and p.prosrc ~ '\\m(ccu_lock_user|ccu_add_month)\\M' and p.proname not in ('ccu_lock_user','ccu_add_month') order by 1`);
  assert.ok(callers.length >= 10, 'found the callers: ' + callers.map((x) => x.proname).join(','));
  // every caller sets its own search_path, so the callee setting only matters for direct calls
  const unset = await dbA.q(`select p.proname from pg_proc p where p.pronamespace='public'::regnamespace and p.prosrc ~ '\\m(ccu_lock_user|ccu_add_month)\\M' and p.proname not in ('ccu_lock_user','ccu_add_month') and p.proconfig is null`);
  assert.deepEqual(unset.map((x) => x.proname), [], 'every caller already has a fixed search_path');
  await dbA.close(); await dbB.close();
});
