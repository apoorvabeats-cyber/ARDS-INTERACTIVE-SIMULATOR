// PostgreSQL 17 MAINTAIN privilege regression tests (real PostgreSQL, real migration files, nothing mocked).
//
// Why this exists: PG17 added the MAINTAIN table privilege (VACUUM, ANALYZE, REINDEX, CLUSTER, REFRESH MATERIALIZED VIEW, LOCK TABLE).
// Supabase's default privileges grant it to anon, authenticated and service_role on every new table. The revoke list
// "insert, update, delete, truncate, references, trigger" does NOT contain it, so authenticated kept it on tables meant to be SELECT-only.
// ccu-maintain-privilege-correction-migration.sql removes it from authenticated on exactly five tables.
//
// The repo bootstrap defines no default privileges, so these tests install Supabase-style ones first. Without that the bug cannot appear.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { freshDb, stopServer } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL = (p) => readFileSync(join(HERE, p), 'utf8');
const BOOT = SQL('bootstrap.sql'), A01 = SQL('../../supabase/sql/ccu-access-migration.sql'), CORR = SQL('../../supabase/sql/ccu-maintain-privilege-correction-migration.sql');
const PAY = SQL('../../supabase/sql/ccu-payment-integrity-migration.sql'), ISO = SQL('../../supabase/sql/ccu-razorpay-environment-isolation.sql'), D01 = SQL('../../supabase/sql/beta-access-hardening.sql');

const FIVE = ['beta_access', 'ccu_config', 'payment_transactions', 'user_subscriptions', 'user_trials'];
// Known, deliberately OUT OF SCOPE of the correction (owner has not decided): tables created by ccu-payment-integrity-migration.sql with the same
// "revoke insert, update, ... ; grant select" pattern. If either list changes, this test must be updated on purpose.
const KNOWN_OUT_OF_SCOPE = ['payment_periods', 'store_periods'];
const ROLES = ['anon', 'authenticated', 'service_role'];
const PRIVS = [['select', 'r'], ['insert', 'a'], ['update', 'w'], ['delete', 'd'], ['truncate', 'D'], ['references', 'x'], ['trigger', 't'], ['maintain', 'm']];
const MATRIX_SQL = `select c.relname t, r.rolname role, ${PRIVS.map(([p, l]) => `case when has_table_privilege(r.oid, c.oid, '${p}') then '${l}' else '' end`).join(' || ')} privs
  from pg_class c cross join (select oid, rolname from pg_roles where rolname = any($1)) r
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p') order by 1, 2`;
const SNAP_SQL = `select x from (
  select 'REL '||c.relname||' kind='||c.relkind::text||' owner='||c.relowner::regrole::text||' rls='||c.relrowsecurity||' force='||c.relforcerowsecurity||' acl='||coalesce(c.relacl::text,'NULL') x from pg_class c where c.relnamespace in ('public'::regnamespace,'auth'::regnamespace) and c.relkind in ('r','p','S')
  union all select 'POL '||tablename||' '||policyname||' '||cmd||' '||roles::text||' q='||coalesce(qual,'')||' wc='||coalesce(with_check,'') from pg_policies
  union all select 'FUN '||p.oid::regprocedure||' owner='||p.proowner::regrole::text||' acl='||coalesce(p.proacl::text,'NULL')||' def='||md5(pg_get_functiondef(p.oid)) from pg_proc p where p.pronamespace in ('public'::regnamespace,'auth'::regnamespace)
  union all select 'TRG '||tgrelid::regclass||' '||pg_get_triggerdef(oid) from pg_trigger where not tgisinternal and tgrelid in (select oid from pg_class where relnamespace = 'public'::regnamespace)
  union all select 'IDX '||indexdef from pg_indexes where schemaname = 'public'
  union all select 'COL '||attrelid::regclass||'.'||attname||' '||format_type(atttypid,atttypmod)||' nn='||attnotnull from pg_attribute where attnum > 0 and not attisdropped and attrelid in (select oid from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p'))
) s order by x`;

let root, dbs = [];
/** A new database with Supabase-style default privileges, then the given SQL files in order. */
async function build(files) {
  const name = 'mp_' + Math.floor(Math.random() * 1e9);
  await root.pool.query(`create database ${name}`);
  const pool = new pg.Pool({ host: root.pool.options.host, port: root.pool.options.port, user: root.pool.options.user, password: 'pw', database: name, max: 2 });
  pool.on('error', () => {});
  dbs.push(pool);
  const c = await pool.connect();
  try {
    await c.query(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
                   alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
                   alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;`);
    for (const f of files) await c.query(f);
  } finally { c.release(); }
  return pool;
}
const matrix = async (pool) => { const m = {}; for (const r of (await pool.query(MATRIX_SQL, [ROLES])).rows) (m[r.t] ||= {})[r.role] = r.privs; return m; };
const snap = async (pool) => (await pool.query(SNAP_SQL)).rows.map((r) => r.x);
const cells = (m) => new Set(Object.entries(m).flatMap(([t, rs]) => Object.entries(rs).flatMap(([r, p]) => PRIVS.map(([n, l]) => `${t}|${r}|${n}|${p.includes(l)}`))));
const holders = (m, role, letter) => Object.keys(m).filter((t) => m[t][role].includes(letter)).sort();
const asRole = async (pool, role, sql) => {
  const c = await pool.connect();
  try { await c.query('begin'); await c.query(`set local role ${role}`); const r = await c.query(sql); return { ok: true, rows: r.rowCount }; }
  catch (e) { return { ok: false, code: e.code }; }
  finally { try { await c.query('rollback'); } catch {} c.release(); }
};

let A, B, C, D, E;       // A: a01 only | B: a01 + correction | C: full chain, no correction | D: full chain, correction after a01 | E: full chain, correction last
before(async () => {
  root = await freshDb();
  [A, B, C, D, E] = [await build([BOOT, A01]), await build([BOOT, A01, CORR]), await build([BOOT, A01, PAY, ISO, D01]), await build([BOOT, A01, CORR, PAY, ISO, D01]), await build([BOOT, A01, PAY, ISO, D01, CORR])];
});
after(async () => { for (const p of dbs) { try { await p.end(); } catch {} } await root?.close(); await stopServer(); });

describe('MAINTAIN privilege correction (PostgreSQL 17)', () => {
  test('the server is PostgreSQL 17 or newer (the MAINTAIN privilege exists)', async () => {
    const v = (await A.query(`select current_setting('server_version_num')::int n`)).rows[0].n;
    assert.ok(v >= 170000, `server_version_num ${v}`);
  });

  test('DETECTOR: without the correction authenticated holds MAINTAIN on exactly the five tables', async () => {
    const m = await matrix(A);
    assert.deepEqual(holders(m, 'authenticated', 'm'), FIVE);
    for (const t of FIVE) assert.equal([...m[t].authenticated].sort().join(''), 'mr', t);         // SELECT + MAINTAIN, nothing else
    const raw = (await A.query(`select c.relname from pg_class c, aclexplode(c.relacl) a where c.relnamespace='public'::regnamespace and c.relkind='r' and a.grantee='authenticated'::regrole and a.privilege_type='MAINTAIN' order by 1`)).rows.map((r) => r.relname);
    assert.deepEqual(raw, FIVE, 'the matrix and the raw ACL must agree, so the detector is not vacuous');
  });

  test('DETECTOR: LOCK TABLE ... ACCESS EXCLUSIVE (a MAINTAIN power) works for authenticated before the correction and is denied after it', async () => {
    const sql = 'lock table public.payment_transactions in access exclusive mode';
    assert.equal((await asRole(A, 'authenticated', sql)).ok, true);
    const after = await asRole(B, 'authenticated', sql);
    assert.deepEqual(after, { ok: false, code: '42501' });
  });

  test('after the correction authenticated holds exactly SELECT on the five tables and MAINTAIN on none of them', async () => {
    const m = await matrix(B);
    for (const t of FIVE) assert.equal(m[t].authenticated, 'r', t);
    assert.deepEqual(holders(m, 'authenticated', 'm').filter((t) => FIVE.includes(t)), []);
  });

  test('the privilege matrix changes in exactly ten cells: the five authenticated MAINTAIN cells (true -> false)', async () => {
    const a = cells(await matrix(A)), b = cells(await matrix(B));
    const diff = [...a].filter((x) => !b.has(x)).concat([...b].filter((x) => !a.has(x))).sort();
    assert.deepEqual(diff, FIVE.flatMap((t) => [`${t}|authenticated|maintain|false`, `${t}|authenticated|maintain|true`]).sort());
  });

  test('unrelated privileges are unchanged: service_role keeps all eight, anon has none, authenticated elsewhere is unchanged', async () => {
    const a = await matrix(A), b = await matrix(B);
    for (const t of Object.keys(a)) {
      assert.equal(b[t].service_role, a[t].service_role, `service_role on ${t}`);
      assert.equal([...b[t].service_role].sort().join(''), [...'rawdDxtm'].sort().join(''), `service_role keeps every privilege on ${t}`);
      assert.equal(b[t].anon, '', `anon on ${t}`);
      if (!FIVE.includes(t)) assert.equal(b[t].authenticated, a[t].authenticated, `authenticated on ${t}`);
    }
  });

  test('only the five ACLs change: owner, RLS, forced-RLS, policies, columns, indexes, triggers, functions and sequences are identical', async () => {
    const sa = await snap(A), sb = await snap(B);
    const oa = sa.filter((l) => !sb.includes(l)), ob = sb.filter((l) => !sa.includes(l));
    assert.equal(oa.length, 5); assert.equal(ob.length, 5);
    assert.ok([...oa, ...ob].every((l) => l.startsWith('REL ')));
    const strip = (l) => l.replace(/ acl=.*$/, '');
    assert.deepEqual(oa.map(strip).sort(), ob.map(strip).sort(), 'same relation, same owner, same RLS state; only acl differs');
    for (const l of ob) assert.match(l, /authenticated=r\//, 'authenticated keeps SELECT'), assert.doesNotMatch(l, /authenticated=r[a-zA-Z]/);
    assert.equal((await B.query(`select count(*)::int n from public.ccu_config`)).rows[0].n, 1, 'seed row untouched');
  });

  test('behaviour after the correction: authenticated can still SELECT, still cannot write; service_role can still LOCK', async () => {
    assert.equal((await asRole(B, 'authenticated', 'select * from public.ccu_config')).ok, true);
    assert.equal((await asRole(B, 'authenticated', 'select * from public.payment_transactions')).ok, true);
    assert.deepEqual(await asRole(B, 'authenticated', 'delete from public.ccu_config'), { ok: false, code: '42501' });
    assert.equal((await asRole(B, 'service_role', 'lock table public.payment_transactions in access exclusive mode')).ok, true);
  });

  test('idempotent: applying the correction a second time changes nothing', async () => {
    const before = await snap(B); await B.query(CORR); assert.deepEqual(await snap(B), before);
  });

  test('fails closed when a01 has not run (relation missing) and changes nothing, including beta_access', async () => {
    const Z = await build([BOOT]);
    const before = await snap(Z);
    await assert.rejects(Z.query(CORR), (e) => e.code === '42P01');
    assert.deepEqual(await snap(Z), before);
  });

  describe('complete migration chain (bootstrap/baseline, a01, payment-integrity, isolation, d01)', () => {
    test('without the correction the full chain leaves MAINTAIN on the five (nothing later fixes it)', async () => {
      assert.deepEqual(holders(await matrix(C), 'authenticated', 'm').filter((t) => FIVE.includes(t)), FIVE);
    });
    test('with the correction (right after a01) the five stay clean after payment-integrity, isolation and d01 - nothing re-grants it', async () => {
      const m = await matrix(D);
      for (const t of FIVE) assert.equal(m[t].authenticated, 'r', t);
    });
    test('order independence: correction right after a01 and correction at the very end give an identical catalog', async () => {
      assert.deepEqual(await snap(D), await snap(E));
    });
    test('chain matrix diff caused by the correction is exactly the five authenticated MAINTAIN cells', async () => {
      const c = cells(await matrix(C)), d = cells(await matrix(D));
      assert.deepEqual([...c].filter((x) => !d.has(x)).sort(), FIVE.map((t) => `${t}|authenticated|maintain|true`).sort());
      assert.deepEqual([...d].filter((x) => !c.has(x)).sort(), FIVE.map((t) => `${t}|authenticated|maintain|false`).sort());
    });
    test('d01 (beta-access-hardening) needs no change: beta_access ends with authenticated=SELECT only', async () => {
      assert.equal((await matrix(D)).beta_access.authenticated, 'r');
    });
    test('anon holds nothing and service_role keeps everything on every public table of the full chain', async () => {
      const m = await matrix(D);
      for (const t of Object.keys(m)) { assert.equal(m[t].anon, '', t); assert.equal([...m[t].service_role].sort().join(''), [...'rawdDxtm'].sort().join(''), t); }
    });
    test('KNOWN OUT-OF-SCOPE: the only other tables where authenticated still holds MAINTAIN are the listed ones (a separate decision)', async () => {
      assert.deepEqual(holders(await matrix(D), 'authenticated', 'm'), KNOWN_OUT_OF_SCOPE);
    });
  });

  describe('the migration file itself', () => {
    const body = CORR.replace(/--.*$/gm, '').trim();
    test('contains exactly one statement: REVOKE MAINTAIN ... FROM authenticated', () => {
      const stmts = body.split(';').map((s) => s.trim()).filter(Boolean);
      assert.equal(stmts.length, 1);
      assert.match(stmts[0], /^revoke\s+maintain\s+on\s+table\b[\s\S]*\bfrom\s+authenticated$/i);
      assert.doesNotMatch(stmts[0].replace(/public\.[a-z_]+/gi, ''), /\b(anon|service_role|all|select|insert|update|delete|truncate|references|trigger)\b/i);
    });
    test('names exactly the five target tables, schema-qualified', () => {
      assert.deepEqual([...body.matchAll(/public\.([a-z_]+)/gi)].map((m) => m[1]).sort(), FIVE);
      assert.ok(!/\bgrant\b/i.test(body));
    });
    test('has no transaction control, DDL on objects, or data change', () => {
      assert.doesNotMatch(body, /\b(begin|commit|rollback|drop|delete|truncate|create|alter|insert|update)\b/i);
    });
    test('ccu-access-migration.sql (a01) is not edited to carry the fix: it still has the original revoke list without MAINTAIN', () => {
      assert.ok(!/revoke\s+maintain/i.test(A01.replace(/--.*$/gm, '')));
    });
  });
});
