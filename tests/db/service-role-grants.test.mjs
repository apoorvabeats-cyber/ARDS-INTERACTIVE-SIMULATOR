// service_role least-privilege grants (ccu-service-role-grants.sql, ccu-service-role-auth-email.sql) against a database that has PRODUCTION's privileges.
// Why this file exists: every earlier test connected as the database owner (a superuser), and the migrations assumed Supabase's historic default
// privileges (service_role holds everything). Production's defaults are different (service_role holds only TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on new
// tables), so the first call as service_role would have been denied. These tests build a database with production's privileges, prove it equals
// production, show the denial, apply the grants and check the exact privilege matrix and every operation the Edge Functions perform directly.
// (The SQL functions are proved separately by running the WHOLE suite with CCU_PROD_ACL=1 CCU_RPC_ROLE=service_role: see README.)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb, stopServer } from './harness.mjs';

after(stopServer);
const SQLF = (f) => readFileSync(new URL('../../supabase/sql/' + f, import.meta.url), 'utf8');

/** relacl of every public table, view and sequence in PRODUCTION (ruuvtmdabnmutxxqgfkj), read 8 Dec 2026 after prod_11 and before any grants file. */
const PRODUCTION_ACL = [
  'S access_audit_log_id_seq {postgres=rwU/postgres}',
  'S payment_mandate_events_id_seq {postgres=rwU/postgres}',
  'r access_audit_log {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r auto_renew_consents {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r beta_access {postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=rwDxtm/postgres}',
  'r ccu_config {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r ccu_deployment {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r ccu_legacy_payment_snapshot {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r ccu_legacy_subscription_snapshot {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r ccu_migration_meta {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r ccu_plan_versions {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r entitlement_floors {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_dispute_events {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_disputes {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_events {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_mandate_events {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_mandates {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_periods {postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=Dxtm/postgres}',
  'r payment_reversals {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r payment_transactions {postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=Dxtm/postgres}',
  'r store_env_rejections {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r store_pending_events {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r store_periods {postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=Dxtm/postgres}',
  'r trial_email_ledger {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'r user_subscriptions {postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=Dxtm/postgres}',
  'r user_trials {postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=Dxtm/postgres}',
  'v auto_renew_consent_status {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'v ccu_migration_report {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
];
const aclOf = async (db) => (await db.q(`select c.relkind::text || ' ' || c.relname || ' ' || coalesce(c.relacl::text, '{' || pg_get_userbyid(c.relowner) || '=' || case c.relkind::text when 'S' then 'rwU' else 'arwdDxtm' end || '/' || pg_get_userbyid(c.relowner) || '}') as l
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','S','v') order by c.relkind, c.relname`)).map((r) => r.l);

/** Run statements as service_role in a transaction that is rolled back (so each check starts from the same data). Returns the value of the last query, or throws the database error. */
async function asServiceRole(db, steps) {
  const c = await db.pool.connect();
  try {
    await c.query('begin'); await c.query('set local role service_role');
    let last; for (const s of steps) last = Array.isArray(s) ? await c.query(s[0], s[1]) : await c.query(s);
    return last;
  } finally { await c.query('rollback').catch(() => {}); c.release(); }
}
const denied = async (db, steps) => { try { await asServiceRole(db, steps); } catch (e) { return e.code; } return null; };

const MATRIX = {   // privileges service_role must hold afterwards (everything else, including truncate/references/trigger/maintain, must be absent)
  access_audit_log: 'select insert', auto_renew_consents: 'select insert update', beta_access: 'select update delete', ccu_config: 'select',
  ccu_deployment: 'select', ccu_legacy_payment_snapshot: 'select', ccu_legacy_subscription_snapshot: 'select', ccu_plan_versions: 'select',
  entitlement_floors: 'select update', payment_dispute_events: 'select insert update', payment_disputes: 'select insert update',
  payment_events: 'select insert update', payment_mandate_events: 'select insert', payment_mandates: 'select insert update',
  payment_periods: 'select insert update', payment_reversals: 'select insert update', payment_transactions: 'select insert update',
  store_env_rejections: 'select insert', store_pending_events: 'select insert update', store_periods: 'select insert update',
  trial_email_ledger: 'select insert update', user_subscriptions: 'select insert update', user_trials: 'select insert update',
  ccu_migration_meta: '', auto_renew_consents_x: undefined, ccu_migration_report: 'select', auto_renew_consent_status: '',
};
delete MATRIX.auto_renew_consents_x;
const ALL = ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger', 'maintain'];

test('PG-1. the rehearsal database has EXACTLY production\'s privileges on all 28 public tables, views and sequences', async () => {
  const db = await freshDb('ccu_prod_nogrants');
  assert.deepEqual(await aclOf(db), PRODUCTION_ACL);
  // and a function created today gets no PUBLIC execute, as in production
  const f = await db.q(`select p.proname, p.proacl::text acl from pg_proc p where p.proname in ('ccu_settle_payment','ccu_audit')  order by 1`);
  for (const r of f) assert.equal(r.acl, '{postgres=X/postgres,service_role=X/postgres}', r.proname);
  await db.close();
});

test('PG-2. BEFORE the grants: the server key is denied on the new tables, and the SQL functions fail with it (the problem this migration fixes)', async () => {
  const db = await freshDb('ccu_prod_nogrants');
  for (const t of ['user_subscriptions', 'payment_transactions', 'access_audit_log', 'ccu_deployment', 'ccu_config', 'user_trials'])
    assert.equal(await denied(db, [`select 1 from public.${t} limit 1`]), '42501', t + ' select');
  assert.equal(await denied(db, ['select public.ccu_active_plan()']), '42501', 'ccu_active_plan runs with the caller\'s privileges and reads ccu_plan_versions');
  assert.equal(await denied(db, [`insert into public.access_audit_log (actor, action) values ('t','t')`]), '42501');
  await db.close();
});

test('PG-3. AFTER the grants: service_role holds exactly the matrix (nothing more: no delete, truncate, references, trigger or maintain unless listed) on every table and view; no sequence privilege', async () => {
  const db = await freshDb('ccu_prod_granted');
  const tables = (await db.q(`select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','v') order by 1`)).map((r) => r.relname);
  assert.deepEqual(tables, Object.keys(MATRIX).sort(), 'every table and view is covered by the matrix (a new table must be added deliberately)');
  for (const t of tables) {
    const want = new Set(MATRIX[t].split(' ').filter(Boolean));
    for (const p of ALL) {
      const has = (await db.q(`select has_table_privilege('service_role', 'public.${t}', '${p}') h`))[0].h;
      assert.equal(has, want.has(p), `${t}: ${p} should be ${want.has(p)}`);
    }
  }
  // ccu_config: UPDATE only on the beta programme columns and updated_by, never on the price / plan columns
  const cols = (await db.q(`select attname, has_column_privilege('service_role', 'public.ccu_config', attname, 'update') u, has_column_privilege('service_role', 'public.ccu_config', attname, 'insert') i from pg_attribute where attrelid = 'public.ccu_config'::regclass and attnum > 0 and not attisdropped order by attnum`));
  const upd = cols.filter((c) => c.u).map((c) => c.attname);
  assert.deepEqual(upd, ['beta_program_active', 'beta_access_mode', 'beta_start_date', 'beta_end_date', 'beta_shutdown_message', 'beta_shutdown_effective_at', 'updated_by']);
  assert.ok(cols.every((c) => !c.i), 'no insert on ccu_config');
  for (const s of ['access_audit_log_id_seq', 'payment_mandate_events_id_seq'])
    for (const p of ['usage', 'select', 'update']) assert.equal((await db.q(`select has_sequence_privilege('service_role', 'public.${s}', '${p}') h`))[0].h, false, s + ' ' + p);
  // auth.users: only id and email, select only
  for (const [col, want] of [['id', true], ['email', true]]) assert.equal((await db.q(`select has_column_privilege('service_role', 'auth.users', '${col}', 'select') h`))[0].h, want);
  assert.equal((await db.q(`select has_table_privilege('service_role', 'auth.users', 'select') h`))[0].h, false, 'not the whole table');
  assert.equal((await db.q(`select has_column_privilege('service_role', 'auth.users', 'email', 'update') h`))[0].h, false);
  await db.close();
});

test('PG-4. anon, authenticated and PUBLIC are untouched, the table owners and RLS are untouched, and nothing is created or dropped', async () => {
  const before = await freshDb('ccu_prod_nogrants'), after_ = await freshDb('ccu_prod_granted');
  const sig = async (db) => ({
    others: await db.q(`select c.relname, a.grantee::regrole::text g, a.privilege_type p from pg_class c join pg_namespace n on n.oid=c.relnamespace, lateral aclexplode(coalesce(c.relacl, acldefault(case c.relkind::text when 'S' then 's'::"char" else 'r'::"char" end, c.relowner))) a where n.nspname='public' and c.relkind in ('r','S','v') and a.grantee::regrole::text <> 'service_role' order by 1,2,3`),
    objects: await db.q(`select c.relname, c.relkind, pg_get_userbyid(c.relowner) o, c.relrowsecurity rls from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' order by 1`),
    fns: await db.q(`select p.proname, p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' order by 1, 2`),
    pol: await db.q(`select tablename, policyname from pg_policies where schemaname='public' order by 1,2`),
  });
  assert.deepEqual(await sig(after_), await sig(before));
  await before.close(); await after_.close();
});

test('PG-5. every direct operation the Edge Functions perform works as service_role after the grants, and the ones they must not do are refused', async () => {
  const db = await freshDb('ccu_prod_granted');
  const uid = await db.user('direct@example.com');
  await db.q(`insert into public.beta_access (user_id, email, access_status) values ($1, 'direct@example.com', 'pending') on conflict (user_id) do nothing`, [uid]);
  const ok = async (name, steps) => { try { await asServiceRole(db, steps); } catch (e) { assert.fail(name + ': ' + e.message); } };
  // _shared/server.ts, payio.ts, trialio.ts, admin-access, admin-beta, delete-account, get-*: the supabase-js calls, as the SQL PostgREST runs
  await ok('audit insert', [[`insert into public.access_audit_log (actor, action, target, detail) values ('a','b','c','{}'::jsonb)`]]);
  await ok('config read', [`select * from public.ccu_config where id = 1`]);
  await ok('config update (beta fields + updated_by) returning *', [[`update public.ccu_config set beta_program_active = true, beta_access_mode = 'open', beta_start_date = null, beta_end_date = null, beta_shutdown_message = 'x', beta_shutdown_effective_at = null, updated_by = 'admin@example.com' where id = 1 returning *`]]);
  await ok('deployment read', [`select store_mode from public.ccu_deployment where id = true`]);
  await ok('beta_access read / approve / delete', [[`select access_status, beta_selected from public.beta_access where user_id = $1`, [uid]], [`update public.beta_access set access_status = 'approved' where user_id = $1 returning user_id, email, access_status, beta_selected, created_at`, [uid]], [`delete from public.beta_access where user_id = $1`, [uid]]]);
  await ok('trials: read, insert, update', [[`insert into public.user_trials (user_id, trial_status, seconds_used) values ($1, 'running', 0)`, [uid]], [`select * from public.user_trials where user_id = $1`, [uid]], [`update public.user_trials set seconds_used = 5 where user_id = $1 returning *`, [uid]]]);
  await ok('trial e-mail ledger: read and upsert', [`select seconds_used from public.trial_email_ledger where email_hash = 'h'`, [`insert into public.trial_email_ledger (email_hash, seconds_used) values ('h', 5) on conflict (email_hash) do update set seconds_used = excluded.seconds_used`]]);
  await ok('subscriptions, payments, periods: the reads', [`select * from public.user_subscriptions limit 1`, `select * from public.payment_transactions limit 1`, `select period_start, period_end, status from public.payment_periods limit 1`]);
  await ok('payment_events finish / fail (update where event_key)', [[`update public.payment_events set processed_at = now(), outcome = 'ok' where event_key = $1`, ['k']], [`update public.payment_events set processed_at = null, outcome = 'failed:x' where event_key = $1`, ['k']]]);
  await ok('migration report (a security_invoker view over five tables)', [`select * from public.ccu_migration_report limit 1000`]);
  // refused
  const no = async (name, steps) => assert.equal(await denied(db, steps), '42501', name);
  await no('no delete on payments', [`delete from public.payment_transactions`]);
  await no('no delete on subscriptions', [`delete from public.user_subscriptions`]);
  await no('no truncate on any table', [`truncate public.payment_transactions`]);
  await no('no price change through ccu_config', [`update public.ccu_config set plan_price_paise = 1 where id = 1`]);
  await no('no insert into ccu_config', [`insert into public.ccu_config (id) values (2)`]);
  await no('ccu_deployment is read-only (the store mode is changed only by the owner)', [`update public.ccu_deployment set store_mode = 'staging'`]);
  await no('ccu_plan_versions is read-only', [`update public.ccu_plan_versions set plan_id = 'x'`]);
  await no('ccu_migration_meta is not readable', [`select * from public.ccu_migration_meta`]);
  await no('auto_renew_consent_status is not readable', [`select * from public.auto_renew_consent_status`]);
  await no('no sequence use', [`select nextval('public.access_audit_log_id_seq')`]);
  await db.q(`alter table auth.users add column if not exists encrypted_password text`);   // the stand-in table has only id and email; production has the real columns
  await no('no other column of auth.users', [`select id, email, encrypted_password from auth.users`]);
  await db.close();
});

test('PG-6. ccu_mandate_report needs the auth e-mail grant: denied without it, works with it (and staging has the same gap)', async () => {
  const db = await freshDb('ccu_prod_nogrants');
  await db.q(SQLF('ccu-service-role-grants.sql'));
  assert.equal(await denied(db, ['select public.ccu_mandate_report()']), '42501');
  await db.q(SQLF('ccu-service-role-auth-email.sql'));
  const r = await asServiceRole(db, ['select public.ccu_mandate_report() as r']);
  assert.ok(r.rows.length === 1);
  await db.close();
});

test('PG-7. the grants are idempotent, and the rollbacks restore the exact previous privileges', async () => {
  const base = await freshDb('ccu_prod_nogrants');
  const aclBefore = await aclOf(base);
  await base.q(SQLF('ccu-service-role-grants.sql'));
  const once = await aclOf(base);
  assert.notDeepEqual(once, aclBefore);
  await base.q(SQLF('ccu-service-role-grants.sql'));
  assert.deepEqual(await aclOf(base), once, 'second run changes nothing');
  await base.q(SQLF('ccu-service-role-auth-email.sql')); await base.q(SQLF('ccu-service-role-auth-email.sql'));
  await base.q(SQLF('ccu-service-role-auth-email-rollback.sql'));
  assert.equal((await base.q(`select has_column_privilege('service_role', 'auth.users', 'email', 'select') h`))[0].h, false);
  await base.q(SQLF('ccu-service-role-grants-rollback.sql'));
  // sequences: the grants file revokes from service_role (already none); the rollback leaves them as production has them
  assert.deepEqual((await aclOf(base)).filter((l) => !l.startsWith('S ')), aclBefore.filter((l) => !l.startsWith('S ')));
  assert.deepEqual((await aclOf(base)).filter((l) => l.startsWith('S ')).map((l) => l.replace(/ \{postgres=rwU\/postgres\}$/, '')), aclBefore.filter((l) => l.startsWith('S ')).map((l) => l.replace(/ \{postgres=rwU\/postgres\}$/, '')));
  await base.close();
});

test('PG-8. three SQL functions that touch different tables run as service_role after the grants (the whole suite as service_role is the full proof: README)', async () => {
  const db = await freshDb('ccu_prod_granted');
  const run = (sql, params = []) => asServiceRole(db, [[sql, params]]).then((r) => r.rows[0].r);
  const plan = await run(`select public.ccu_active_plan() as r`);
  assert.ok(plan && plan.price_paise > 0);
  assert.ok(await run(`select public.ccu_event_claim('k:1', 'razorpay', 'payment.captured') as r`));
  await asServiceRole(db, [[`select public.ccu_audit('a@example.com', 'test', 'x', '{}'::jsonb)`]]);
  await db.close();
});
