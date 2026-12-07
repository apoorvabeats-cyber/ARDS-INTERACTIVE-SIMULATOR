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
const SEQ = SQL('../../supabase/sql/ccu-sequence-privilege-correction-migration.sql');
const CORR2 = SQL('../../supabase/sql/ccu-maintain-privilege-correction-2-periods-migration.sql');
const BOOT = SQL('bootstrap.sql'), A01 = SQL('../../supabase/sql/ccu-access-migration.sql'), CORR = SQL('../../supabase/sql/ccu-maintain-privilege-correction-migration.sql');
const PAY = SQL('../../supabase/sql/ccu-payment-integrity-migration.sql'), ISO = SQL('../../supabase/sql/ccu-razorpay-environment-isolation.sql'), D01 = SQL('../../supabase/sql/beta-access-hardening.sql');

const FIVE = ['beta_access', 'ccu_config', 'payment_transactions', 'user_subscriptions', 'user_trials'];
// Known, deliberately OUT OF SCOPE of the correction (owner has not decided): tables created by ccu-payment-integrity-migration.sql with the same
// "revoke insert, update, ... ; grant select" pattern. If either list changes, this test must be updated on purpose.
const SEQNAME = 'payment_mandate_events_id_seq';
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


const SEQ_SQL = `select c.relname s, r.rolname role,
  (has_sequence_privilege(r.oid, c.oid, 'usage')::int::text || has_sequence_privilege(r.oid, c.oid, 'select')::int::text || has_sequence_privilege(r.oid, c.oid, 'update')::int::text) p
  from pg_class c cross join (select oid, rolname from pg_roles where rolname = any($1)) r where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' order by 1, 2`;
const seqMatrix = async (pool) => { const m = {}; for (const r of (await pool.query(SEQ_SQL, [ROLES])).rows) (m[r.s] ||= {})[r.role] = r.p; return m; };
const seqCells = (m) => new Set(Object.entries(m).flatMap(([s, rs]) => Object.entries(rs).flatMap(([r, p]) => ['usage', 'select', 'update'].map((n, i) => `${s}|${r}|${n}|${p[i] === '1'}`))));
const sqlBody = (s) => s.replace(/--.*$/gm, '').trim();

let S0, S1, S2, S3;   // S0: full chain, no sequence fix | S1: fix right after payment-integrity | S2: fix at the very end | S3: a01 + payment-integrity + fix only
before(async () => {
  root = await freshDb();
  S0 = await build([BOOT, A01, CORR, PAY, CORR2, ISO, D01]);
  S1 = await build([BOOT, A01, CORR, PAY, SEQ, CORR2, ISO, D01]);
  S2 = await build([BOOT, A01, CORR, PAY, CORR2, ISO, D01, SEQ]);
  S3 = await build([BOOT, A01, PAY, SEQ]);
});
after(async () => { for (const p of dbs) { try { await p.end(); } catch {} } await root?.close(); await stopServer(); });

describe('sequence privilege correction: payment_mandate_events_id_seq (PostgreSQL 17)', () => {
  test('DETECTOR: without the correction anon and authenticated hold USAGE, SELECT and UPDATE on the sequence; the audit-log sequence is already clean', async () => {
    const m = await seqMatrix(S0);
    assert.equal(m[SEQNAME].anon, '111'); assert.equal(m[SEQNAME].authenticated, '111'); assert.equal(m[SEQNAME].service_role, '111');
    assert.equal(m.access_audit_log_id_seq.anon, '000'); assert.equal(m.access_audit_log_id_seq.authenticated, '000'); assert.equal(m.access_audit_log_id_seq.service_role, '111');
    const raw = (await S0.query(`select a.grantee::regrole::text g from pg_class c, aclexplode(c.relacl) a where c.relname = $1 order by 1`, [SEQNAME])).rows.map((r) => r.g);
    assert.ok(raw.includes('anon') && raw.includes('authenticated') && raw.includes('service_role'), 'raw ACL agrees: ' + raw);
  });
  test('DETECTOR: nextval works for anon and authenticated before the correction and is denied (42501) after it', async () => {
    const sql = `select nextval('public.${SEQNAME}')`;
    for (const r of ['anon', 'authenticated']) {
      assert.equal((await asRole(S0, r, sql)).ok, true, r + ' before');
      assert.deepEqual(await asRole(S1, r, sql), { ok: false, code: '42501' }, r + ' after');
      assert.deepEqual(await asRole(S1, r, `select setval('public.${SEQNAME}', 1000)`), { ok: false, code: '42501' }, r + ' setval after');
      assert.deepEqual(await asRole(S1, r, `select last_value from public.${SEQNAME}`), { ok: false, code: '42501' }, r + ' read after');
    }
  });
  test('after the correction anon and authenticated hold nothing on the sequence; service_role keeps USAGE, SELECT and UPDATE', async () => {
    const m = await seqMatrix(S1);
    assert.equal(m[SEQNAME].anon, '000'); assert.equal(m[SEQNAME].authenticated, '000'); assert.equal(m[SEQNAME].service_role, '111');
  });
  test('the sequence-privilege matrix changes in exactly six cells (anon and authenticated x usage/select/update, true -> false)', async () => {
    const a = seqCells(await seqMatrix(S0)), b = seqCells(await seqMatrix(S1));
    const diff = [...a].filter((x) => !b.has(x)).concat([...b].filter((x) => !a.has(x))).sort();
    const want = ['anon', 'authenticated'].flatMap((r) => ['usage', 'select', 'update'].flatMap((n) => [`${SEQNAME}|${r}|${n}|false`, `${SEQNAME}|${r}|${n}|true`])).sort();
    assert.deepEqual(diff, want);
  });
  test('service_role keeps working: nextval, and a real mandate + mandate-event insert, succeed after the correction', async () => {
    assert.equal((await asRole(S1, 'service_role', `select nextval('public.${SEQNAME}')`)).ok, true);
    const ins = await asRole(S1, 'service_role', `with m as (insert into public.payment_mandates (account_ref, provider_ref) values ('00000000-0000-0000-0000-0000000000f1', 'sub_ABCDEF123') returning id) insert into public.payment_mandate_events (mandate_id, event, detail) select id, 'created', '{}'::jsonb from m`);
    assert.deepEqual({ ok: ins.ok }, { ok: true }, JSON.stringify(ins));
    assert.equal((await asRole(S1, 'service_role', `select 1 from public.payment_mandate_events where false`)).ok, true);
  });
  test('table privileges are untouched: the table matrix is identical before and after', async () => {
    assert.deepEqual(await matrix(S0), await matrix(S1));
  });
  test('only the one sequence ACL changes; every table, owner, RLS flag, policy, function, trigger, index and column is identical', async () => {
    const sa = await snap(S0), sb = await snap(S1);
    const oa = sa.filter((l) => !sb.includes(l)), ob = sb.filter((l) => !sa.includes(l));
    assert.equal(oa.length, 1); assert.equal(ob.length, 1);
    assert.ok(oa[0].startsWith('REL ' + SEQNAME + ' ') && ob[0].startsWith('REL ' + SEQNAME + ' '));
    const strip = (l) => l.replace(/ acl=.*$/, '');
    assert.equal(strip(oa[0]), strip(ob[0]));
    assert.doesNotMatch(ob[0], /anon=|authenticated=/);
    assert.match(ob[0], /service_role=rwU\//);
  });
  test('the other sequence (access_audit_log_id_seq) is unchanged', async () => {
    const a = (await seqMatrix(S0)).access_audit_log_id_seq, b = (await seqMatrix(S1)).access_audit_log_id_seq;
    assert.deepEqual(a, b);
  });
  test('order independence: correction right after payment-integrity vs at the very end gives an identical catalog', async () => {
    assert.deepEqual(await snap(S1), await snap(S2));
  });
  test('independent of Part 1 and Part 2: on a01 + payment-integrity alone it changes exactly the same sequence cells and no table privilege', async () => {
    const m = await seqMatrix(S3); assert.equal(m[SEQNAME].anon, '000'); assert.equal(m[SEQNAME].authenticated, '000'); assert.equal(m[SEQNAME].service_role, '111');
    const t = await matrix(S3); for (const x of FIVE) assert.equal(t[x].authenticated, 'rm', 'MAINTAIN still there without Part 1: ' + x);
  });
  test('idempotent: a second application changes nothing', async () => {
    const before = await snap(S1); await S1.query(SEQ); assert.deepEqual(await snap(S1), before);
  });
  test('fails closed when payment-integrity has not run (sequence missing) and changes nothing', async () => {
    const Z = await build([BOOT, A01, CORR]); const before = await snap(Z);
    await assert.rejects(Z.query(SEQ), (e) => e.code === '42P01');
    assert.deepEqual(await snap(Z), before);
  });
  test('Part 1 and Part 2 are not modified: their SHA-256 values are the reviewed ones', () => {
    assert.equal(createHash('sha256').update(CORR).digest('hex'), 'f5c99da711b8aa5fc0965eaa1765bff1ca1f2e49f4f3deeb6bfe7efa5dd96117');
    assert.equal(createHash('sha256').update(CORR2).digest('hex'), '7771cc514e7966c1f11408999e8ee34efb0d976b165a56108d0318cf6dd5fddd');
  });
  describe('the migration file itself', () => {
    const body = sqlBody(SEQ);
    test('exactly one statement: REVOKE USAGE, SELECT, UPDATE ON SEQUENCE ... FROM anon, authenticated', () => {
      const stmts = body.split(';').map((s) => s.trim()).filter(Boolean);
      assert.equal(stmts.length, 1);
      assert.match(stmts[0].replace(/\s+/g, ' '), /^revoke usage, select, update on sequence public\.payment_mandate_events_id_seq from anon, authenticated$/i);
    });
    test('never mentions service_role, a grant, transaction control, or any DDL/DML', () => {
      assert.doesNotMatch(body, /\b(service_role|grant|begin|commit|rollback|drop|delete|truncate|create|alter|insert|update\s+public|all)\b/i);
    });
  });
  describe('b01 documentation accuracy (comments only; no executable change)', () => {
    const code = PAY.replace(/^\s*--.*$/gm, '');
    test('the header no longer claims "DROPS NOTHING" and lists the drops that the code really has', () => {
      assert.doesNotMatch(PAY.slice(0, 2500), /DROPS NOTHING/);
      const nTrg = (code.match(/^drop trigger if exists/gim) || []).length, nPol = (code.match(/^drop policy if exists/gim) || []).length, nFn = (code.match(/^drop function if exists/gim) || []).length;
      assert.deepEqual([nTrg, nPol, nFn], [10, 2, 1], 'the code has 10 triggers, 2 policies and 1 function drop');
      assert.match(PAY.slice(0, 2500), /"drop trigger if exists" \(10\) and "drop policy if exists" \(2\)/);
      assert.match(PAY.slice(0, 2500), /ccu_store_commit/);
      assert.match(PAY.slice(0, 2500), /user_subscriptions\.mandate_status/);
    });
    test('the code has no DROP TABLE / COLUMN / SCHEMA, no DELETE and no TRUNCATE statement', () => {
      assert.doesNotMatch(code, /\bdrop\s+(table|column|schema|view|index|type|extension)\b/i);
      assert.doesNotMatch(code, /\bdelete\s+from\b/i);
      assert.doesNotMatch(code, /^\s*truncate\b/im);
    });
    test('the README no longer says it "drops nothing"', () => {
      const r = readFileSync(join(HERE, '../../supabase/README-access.md'), 'utf8');
      assert.doesNotMatch(r, /It drops nothing/);
      assert.match(r, /deletes no row and drops no table, column or data/);
    });
  });
});
