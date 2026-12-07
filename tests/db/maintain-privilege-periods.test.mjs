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
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { freshDb, stopServer } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL = (p) => readFileSync(join(HERE, p), 'utf8');
const CORR2 = SQL('../../supabase/sql/ccu-maintain-privilege-correction-2-periods-migration.sql');
const BOOT = SQL('bootstrap.sql'), A01 = SQL('../../supabase/sql/ccu-access-migration.sql'), CORR = SQL('../../supabase/sql/ccu-maintain-privilege-correction-migration.sql');
const PAY = SQL('../../supabase/sql/ccu-payment-integrity-migration.sql'), ISO = SQL('../../supabase/sql/ccu-razorpay-environment-isolation.sql'), D01 = SQL('../../supabase/sql/beta-access-hardening.sql');

const FIVE = ['beta_access', 'ccu_config', 'payment_transactions', 'user_subscriptions', 'user_trials'];
// Known, deliberately OUT OF SCOPE of the correction (owner has not decided): tables created by ccu-payment-integrity-migration.sql with the same
// "revoke insert, update, ... ; grant select" pattern. If either list changes, this test must be updated on purpose.
const TWO = ['payment_periods', 'store_periods'];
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


let P0, P1, P2, P3;   // P0: full chain with part 1 only | P1: + part 2 right after payment-integrity | P2: part 2 at the very end | P3: chain without part 1 but with part 2
before(async () => {
  root = await freshDb();
  P0 = await build([BOOT, A01, CORR, PAY, ISO, D01]);
  P1 = await build([BOOT, A01, CORR, PAY, CORR2, ISO, D01]);
  P2 = await build([BOOT, A01, CORR, PAY, ISO, D01, CORR2]);
  P3 = await build([BOOT, A01, PAY, ISO, D01, CORR2]);
});
after(async () => { for (const p of dbs) { try { await p.end(); } catch {} } await root?.close(); await stopServer(); });

describe('MAINTAIN privilege correction part 2: payment_periods, store_periods (PostgreSQL 17)', () => {
  test('DETECTOR: with part 1 only, authenticated holds MAINTAIN on exactly the two tables, nowhere else', async () => {
    const m = await matrix(P0);
    assert.deepEqual(holders(m, 'authenticated', 'm'), TWO);
    for (const t of TWO) assert.equal([...m[t].authenticated].sort().join(''), 'mr', t);
  });
  test('after part 2 authenticated holds MAINTAIN on NO public table at all, and exactly SELECT on the two', async () => {
    const m = await matrix(P1);
    assert.deepEqual(holders(m, 'authenticated', 'm'), []);
    for (const t of TWO) assert.equal(m[t].authenticated, 'r', t);
  });
  test('the matrix changes in exactly four cells: the two authenticated MAINTAIN cells (true -> false)', async () => {
    const a = cells(await matrix(P0)), b = cells(await matrix(P1));
    const diff = [...a].filter((x) => !b.has(x)).concat([...b].filter((x) => !a.has(x))).sort();
    assert.deepEqual(diff, TWO.flatMap((t) => [`${t}|authenticated|maintain|false`, `${t}|authenticated|maintain|true`]).sort());
  });
  test('unrelated privileges unchanged: service_role keeps all eight, anon none, authenticated elsewhere identical (incl. the five from part 1)', async () => {
    const a = await matrix(P0), b = await matrix(P1);
    for (const t of Object.keys(a)) {
      assert.equal(b[t].service_role, a[t].service_role, t);
      assert.equal([...b[t].service_role].sort().join(''), [...'rawdDxtm'].sort().join(''), t);
      assert.equal(b[t].anon, '', t);
      if (!TWO.includes(t)) assert.equal(b[t].authenticated, a[t].authenticated, t);
    }
  });
  test('only the two ACLs change; owner, RLS, policies, columns, indexes, triggers, functions, sequences identical', async () => {
    const sa = await snap(P0), sb = await snap(P1);
    const oa = sa.filter((l) => !sb.includes(l)), ob = sb.filter((l) => !sa.includes(l));
    assert.equal(oa.length, 2); assert.equal(ob.length, 2);
    assert.ok([...oa, ...ob].every((l) => l.startsWith('REL ')));
    const strip = (l) => l.replace(/ acl=.*$/, '');
    assert.deepEqual(oa.map(strip).sort(), ob.map(strip).sort());
    for (const l of ob) { assert.match(l, /authenticated=r\//); assert.doesNotMatch(l, /authenticated=r[a-zA-Z]/); }
  });
  test('behaviour: LOCK TABLE ACCESS EXCLUSIVE on both tables works for authenticated before and is denied (42501) after; SELECT still works; service_role can still lock', async () => {
    for (const t of TWO) {
      const sql = `lock table public.${t} in access exclusive mode`;
      assert.equal((await asRole(P0, 'authenticated', sql)).ok, true, t);
      assert.deepEqual(await asRole(P1, 'authenticated', sql), { ok: false, code: '42501' }, t);
      assert.equal((await asRole(P1, 'authenticated', `select * from public.${t}`)).ok, true, t);
      assert.equal((await asRole(P1, 'service_role', sql)).ok, true, t);
    }
  });
  test('order independence: part 2 right after payment-integrity vs at the very end gives an identical catalog', async () => {
    assert.deepEqual(await snap(P1), await snap(P2));
  });
  test('independent of part 1: without part 1 the same two cells change and the five from part 1 keep MAINTAIN', async () => {
    const m = await matrix(P3);
    assert.deepEqual(holders(m, 'authenticated', 'm'), FIVE);
  });
  test('idempotent: a second application changes nothing', async () => {
    const before = await snap(P1); await P1.query(CORR2); assert.deepEqual(await snap(P1), before);
  });
  test('fails closed when payment-integrity has not run (relation missing) and changes nothing', async () => {
    const Z = await build([BOOT, A01, CORR]);
    const before = await snap(Z);
    await assert.rejects(Z.query(CORR2), (e) => e.code === '42P01');
    assert.deepEqual(await snap(Z), before);
  });
  test('part 1 is not modified by part 2: its SHA-256 is the reviewed one', () => {
    assert.equal(createHash('sha256').update(CORR).digest('hex'), 'f5c99da711b8aa5fc0965eaa1765bff1ca1f2e49f4f3deeb6bfe7efa5dd96117');
  });
  describe('the part-2 migration file itself', () => {
    const body = CORR2.replace(/--.*$/gm, '').trim();
    test('exactly one statement: REVOKE MAINTAIN ... FROM authenticated', () => {
      const stmts = body.split(';').map((s) => s.trim()).filter(Boolean);
      assert.equal(stmts.length, 1);
      assert.match(stmts[0], /^revoke\s+maintain\s+on\s+table\b[\s\S]*\bfrom\s+authenticated$/i);
      assert.doesNotMatch(stmts[0].replace(/public\.[a-z_]+/gi, ''), /\b(anon|service_role|all|select|insert|update|delete|truncate|references|trigger)\b/i);
    });
    test('names exactly the two tables, schema-qualified; no grant, no transaction control, no DDL or data change', () => {
      assert.deepEqual([...body.matchAll(/public\.([a-z_]+)/gi)].map((m) => m[1]).sort(), TWO);
      assert.doesNotMatch(body, /\b(grant|begin|commit|rollback|drop|delete|truncate|create|alter|insert|update)\b/i);
    });
  });
});
