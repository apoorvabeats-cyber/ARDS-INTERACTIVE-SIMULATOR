// Tests for findings F-B (ccu_config.updated_by readable by every signed-in user) and F-C (helper functions executable by PUBLIC/anon/authenticated).
// Real PostgreSQL + the real migrations; ccu-config-column-privileges.sql (staging_08) and ccu-helper-function-privileges.sql (staging_09) are applied inside each test, on the database WITHOUT the hardening migrations, so before/after can be compared.
// Browser roles are exercised for real: the test connects as the role (SET ROLE) and runs the same statements a browser's request would.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { freshDb as freshDbRaw, stopServer, SIGNUP_FN, SIGNUP_TRIGGER } from './harness.mjs';
/** The database WITHOUT the hardening migrations, plus the sign-up function and trigger as staging_00 creates them. */
const freshDb = async () => { const db = await freshDbRaw('ccu_template'); await db.q(SIGNUP_FN); await db.q(SIGNUP_TRIGGER); return db; };
import { fakeRazorpay, wire, buy } from './support.mjs';
after(stopServer);

const HERE = dirname(fileURLToPath(import.meta.url));
const FB = readFileSync(resolve(HERE, '../../supabase/sql/ccu-config-column-privileges.sql'), 'utf8');
const FC = readFileSync(resolve(HERE, '../../supabase/sql/ccu-helper-function-privileges.sql'), 'utf8');
const FUNCS = ['public.ccu_add_month(timestamptz)', 'public.ccu_config_price_lock()', 'public.ccu_consent_immutable()', 'public.ccu_touch_updated_at()', 'public.handle_new_user()'];
const CLIENT_COLS = ['beta_shutdown_message', 'beta_shutdown_effective_at', 'beta_end_date'];     // what critical-care-universe/auth/access.js selects
const ALL_BUT_UPDATED_BY = ['id', 'beta_program_active', 'beta_access_mode', 'beta_start_date', 'beta_end_date', 'beta_shutdown_message', 'beta_shutdown_effective_at', 'plan_id', 'plan_price_paise', 'plan_currency', 'plan_period_days', 'trial_seconds', 'grace_days', 'updated_at'];

/** Runs sql as `role` on one connection and always puts the role back. */
async function asRole(db, role, sql, params = []) {
  const c = await db.pool.connect();
  try { await c.query(`set role ${role}`); return (await c.query(sql, params)).rows; }
  finally { await c.query('reset role').catch(() => {}); c.release(); }
}
const denied = (p) => assert.rejects(p, (e) => e.code === '42501');
const supabaseServiceGrants = (db) => db.q(`grant usage on schema public to service_role; grant all on all tables in schema public to service_role`);   // what Supabase's default privileges give service_role
const adminWrote = (db) => db.q(`update public.ccu_config set updated_by = 'admin@example.com' where id = 1`);

// ======================================================================== F-B
test('FB-0. BEFORE (control): any signed-in browser can read the administrator e-mail from ccu_config.updated_by', async () => {
  const db = await freshDb(); await adminWrote(db);
  const r = await asRole(db, 'authenticated', `select updated_by from public.ccu_config where id = 1`);
  assert.equal(r[0].updated_by, 'admin@example.com');
  await db.close();
});

test('FB-1. AFTER: the exact browser read still works; updated_by and select * are refused; anon still sees nothing', async () => {
  const db = await freshDb(); await db.q(FB); await adminWrote(db);
  const ok = await asRole(db, 'authenticated', `select ${CLIENT_COLS.join(', ')} from public.ccu_config where id = 1`);
  assert.equal(ok.length, 1); assert.ok(typeof ok[0].beta_shutdown_message === 'string' && ok[0].beta_shutdown_message.length > 10, 'the closure notice is still readable');
  await denied(asRole(db, 'authenticated', `select updated_by from public.ccu_config where id = 1`));
  await denied(asRole(db, 'authenticated', `select * from public.ccu_config where id = 1`));
  await denied(asRole(db, 'authenticated', `select count(*) from public.ccu_config where updated_by is not null`));       // not usable as a filter / oracle either
  await denied(asRole(db, 'anon', `select id from public.ccu_config`));
  await db.close();
});

test('FB-2. AFTER: the server is unaffected (service_role reads everything and writes updated_by; triggers still fire); browsers still cannot write', async () => {
  const db = await freshDb(); await db.q(FB); await supabaseServiceGrants(db);
  const before = (await asRole(db, 'service_role', `select * from public.ccu_config where id = 1`))[0];
  assert.ok('updated_by' in before);
  await new Promise((r) => setTimeout(r, 20));
  const up = await asRole(db, 'service_role', `update public.ccu_config set updated_by = 'admin@example.com', grace_days = 4 where id = 1 returning updated_by, grace_days, updated_at`);
  assert.deepEqual([up[0].updated_by, up[0].grace_days], ['admin@example.com', 4]);
  assert.ok(new Date(up[0].updated_at) > new Date(before.updated_at), 'ccu_touch_updated_at still fires');
  for (const role of ['authenticated', 'anon']) await denied(asRole(db, role, `update public.ccu_config set grace_days = 9 where id = 1`));
  await db.close();
});

test('FB-3. AFTER: exact column privileges (14 readable, updated_by not), policy untouched, table privileges not widened, running it twice is harmless', async () => {
  const db = await freshDb(); await db.q(FB);
  const cols = await db.q(`select column_name, has_column_privilege('authenticated', 'public.ccu_config', column_name, 'select') as ok from information_schema.columns where table_schema='public' and table_name='ccu_config' order by ordinal_position`);
  assert.deepEqual(cols.filter((c) => c.ok).map((c) => c.column_name), ALL_BUT_UPDATED_BY);
  assert.deepEqual(cols.filter((c) => !c.ok).map((c) => c.column_name), ['updated_by']);
  const tbl = (await db.q(`select has_table_privilege('authenticated','public.ccu_config','select') s, has_table_privilege('authenticated','public.ccu_config','insert') i, has_table_privilege('authenticated','public.ccu_config','update') u, has_table_privilege('authenticated','public.ccu_config','delete') d, has_table_privilege('anon','public.ccu_config','select') a`))[0];
  assert.deepEqual(tbl, { s: false, i: false, u: false, d: false, a: false }, 'no table-level privilege left; only the column grants');
  const pol = await db.q(`select polname, polcmd, pg_get_expr(polqual, polrelid) q from pg_policy where polrelid='public.ccu_config'::regclass`);
  assert.deepEqual(pol.map((p) => [p.polname, p.polcmd, p.q]), [['ccu_config_read', 'r', 'true']], 'the policy is exactly as before');
  const acl1 = (await db.q(`select relacl::text a from pg_class where oid='public.ccu_config'::regclass`))[0].a;
  await db.q(FB);
  assert.equal((await db.q(`select relacl::text a from pg_class where oid='public.ccu_config'::regclass`))[0].a, acl1, 'second run changes nothing');
  await db.close();
});

test('FB-4. every column named in the grant exists, and nothing else in the table is left out by accident (the list equals the table minus updated_by)', async () => {
  const db = await freshDb();
  const all = (await db.q(`select column_name from information_schema.columns where table_schema='public' and table_name='ccu_config' order by ordinal_position`)).map((r) => r.column_name);
  assert.deepEqual(all.filter((c) => c !== 'updated_by'), ALL_BUT_UPDATED_BY);
  await db.close();
});

test('FB-5. AFTER, from a HOSTILE starting state: a SELECT held through PUBLIC, through anon, or as a column grant is also closed (not only authenticated)', async () => {
  const hostile = async (db) => {
    await db.q(`do $$ begin if not exists (select 1 from pg_roles where rolname='stranger') then create role stranger nologin; end if; end $$`);   // holds nothing of its own: sees only what PUBLIC gives
    await db.q(`grant usage on schema public to stranger, anon, authenticated`);
    await db.q(`grant select on public.ccu_config to public; grant select on public.ccu_config to anon; grant select (updated_by) on public.ccu_config to anon, authenticated`);
    await adminWrote(db);
  };
  const can = (db, role) => db.q(`select has_column_privilege($1, 'public.ccu_config', 'updated_by', 'select') as ok`, [role]).then((r) => r[0].ok);
  const before = await freshDb(); await hostile(before);                                            // control: the hostile state really does expose updated_by through every route
  for (const r of ['stranger', 'anon', 'authenticated']) assert.equal(await can(before, r), true, `control: ${r} can read updated_by before the migration`);
  assert.deepEqual(await asRole(before, 'stranger', `select updated_by from public.ccu_config where id = 1`), [], 'control: the PUBLIC grant lets the statement run; only the row policy (to authenticated) hides the row, so the privilege is the layer being closed here');
  await before.close();
  const db = await freshDb(); await hostile(db); await db.q(FB);
  for (const r of ['stranger', 'anon']) { assert.equal(await can(db, r), false, `${r} cannot read updated_by`); await denied(asRole(db, r, `select id from public.ccu_config`)); }
  assert.equal(await can(db, 'authenticated'), false, 'authenticated cannot read updated_by');
  const cols = (await db.q(`select a.attname from pg_attribute a where a.attrelid = 'public.ccu_config'::regclass and a.attnum > 0 and not a.attisdropped and has_column_privilege('authenticated', a.attrelid, a.attname, 'select') order by 1`)).map((x) => x.attname);
  assert.deepEqual(cols, [...ALL_BUT_UPDATED_BY].sort(), 'authenticated reads exactly the listed columns');
  assert.equal((await db.q(`select ((select count(*) from pg_attribute a where a.attrelid='public.ccu_config'::regclass and a.attnum>0 and not a.attisdropped and has_column_privilege('stranger', a.attrelid, a.attname, 'select'))) n`))[0].n, '0', 'PUBLIC gives no column of ccu_config to anyone');
  await db.close();
});

// ======================================================================== F-C
const execFor = (db, role) => db.q(`select ${FUNCS.map((f, i) => `has_function_privilege('${role}', '${f}', 'execute') as f${i}`).join(', ')}`).then((r) => Object.values(r[0]));
const publicExec = (db) => db.q(`select p.oid::regprocedure::text fn from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE' and p.oid = any (array[${FUNCS.map((f) => `'${f}'::regprocedure`).join(', ')}]) order by 1`).then((r) => r.map((x) => x.fn));

test('FC-0. BEFORE (control): anon, authenticated and PUBLIC can execute all five helper functions', async () => {
  const db = await freshDb();
  assert.deepEqual(await execFor(db, 'anon'), [true, true, true, true, true]);
  assert.deepEqual(await execFor(db, 'authenticated'), [true, true, true, true, true]);
  assert.equal((await publicExec(db)).length, 5);
  const r = await asRole(db, 'anon', `select public.ccu_add_month(now()) as m`); assert.ok(r[0].m, 'anon can call ccu_add_month today');
  await db.close();
});

test('FC-1. AFTER: PUBLIC, anon and authenticated cannot execute any of the five (and get permission denied); service_role and the owner still can', async () => {
  const db = await freshDb(); await db.q(FC);
  assert.deepEqual(await execFor(db, 'anon'), [false, false, false, false, false]);
  assert.deepEqual(await execFor(db, 'authenticated'), [false, false, false, false, false]);
  assert.deepEqual(await publicExec(db), []);
  assert.deepEqual(await execFor(db, 'service_role'), [true, true, true, true, true]);
  assert.deepEqual(await execFor(db, 'postgres'), [true, true, true, true, true]);
  await denied(asRole(db, 'anon', `select public.ccu_add_month(now())`));
  await denied(asRole(db, 'authenticated', `select public.ccu_add_month(now())`));
  await denied(asRole(db, 'authenticated', `select public.handle_new_user()`));
  const ok = await asRole(db, 'service_role', `select public.ccu_add_month(now()) as m`); assert.ok(ok[0].m);
  await db.close();
});

test('FC-2. AFTER: the triggers still fire for their writers (touch, price lock, consent immutability)', async () => {
  const db = await freshDb(); await db.q(FC); await supabaseServiceGrants(db);
  const t0 = (await asRole(db, 'service_role', `select updated_at from public.ccu_config where id=1`))[0].updated_at; await new Promise((r) => setTimeout(r, 20));
  await asRole(db, 'service_role', `update public.ccu_config set grace_days = 5 where id = 1`);
  assert.ok(new Date((await asRole(db, 'service_role', `select updated_at from public.ccu_config where id=1`))[0].updated_at) > new Date(t0), 'ccu_touch_updated_at fired');
  await assert.rejects(asRole(db, 'service_role', `update public.ccu_config set plan_price_paise = 99900 where id = 1`), /can only be changed to match an ACTIVE row/);
  const u = await db.user();
  const [{ id }] = await db.q(`insert into public.auto_renew_consents (user_id, account_ref, plan_id, plan_version, terms_version, consent_version, consent_text_sha256) values ($1,$1,'CCU_MONTHLY',1,'t','c','sha') returning id`, [u]);
  await assert.rejects(asRole(db, 'service_role', `update public.auto_renew_consents set consent_version = 'x' where id = $1`, [id]), /consent records are immutable/);
  await db.close();
});

test('FC-3. AFTER: sign-up still works. A role with NO execute on handle_new_user inserts into auth.users and the trigger still creates the pending beta_access row', async () => {
  const db = await freshDb(); await db.q(FC);
  await db.q(`do $$ begin if not exists (select 1 from pg_roles where rolname='authflow') then create role authflow nologin; end if; end $$`);
  await db.q(`grant usage on schema auth to authflow; grant insert, select on auth.users to authflow`);
  assert.equal((await db.q(`select has_function_privilege('authflow','public.handle_new_user()','execute') ok`))[0].ok, false, 'the signing-up role has no EXECUTE on the function');
  const email = 'newdoc@example.com';
  await asRole(db, 'authflow', `insert into auth.users (email) values ($1)`, [email]);
  const b = await db.q(`select access_status from public.beta_access where email = $1`, [email]);
  assert.deepEqual(b.map((x) => x.access_status), ['pending']);
  await db.close();
});

test('FC-4. the migration fails loudly and changes nothing when one of the five functions is missing; running it twice is harmless', async () => {
  const db = await freshDb();
  await db.q(`drop trigger on_auth_user_created on auth.users; drop function public.handle_new_user()`);
  await assert.rejects(db.q(FC), /handle_new_user\(\) does not exist; nothing was changed/);
  const four = await db.q(`select ${FUNCS.slice(0, 4).map((f, i) => `has_function_privilege('anon', '${f}', 'execute') as f${i}`).join(', ')}`);
  assert.deepEqual(Object.values(four[0]), [true, true, true, true], 'nothing was revoked by the failed run');
  await db.close();
  const ok = await freshDb(); await ok.q(FC); const a1 = JSON.stringify(await ok.q(`select p.proname, p.proacl::text from pg_proc p where p.oid = any (array[${FUNCS.map((f) => `'${f}'::regprocedure`).join(', ')}]) order by 1`));
  await ok.q(FC); assert.equal(JSON.stringify(await ok.q(`select p.proname, p.proacl::text from pg_proc p where p.oid = any (array[${FUNCS.map((f) => `'${f}'::regprocedure`).join(', ')}]) order by 1`)), a1);
  await ok.close();
});

test('FC-6. nothing legitimate reaches the five helpers as authenticated or anon: no policy/default/check/index/view depends on them, their only callers are server-only invoker functions, and no browser code calls them', async () => {
  const db = await freshDb(); await db.q(FB); await db.q(FC);
  const HELPERS = ['ccu_add_month', 'ccu_config_price_lock', 'ccu_consent_immutable', 'ccu_touch_updated_at', 'handle_new_user'];
  const RE = HELPERS.join('|');
  // 1. Nothing evaluated with the browser's own privileges (policy, column default, CHECK, index expression, view) calls a helper: those WOULD need EXECUTE at query time.
  const exprs = await db.q(`select 'policy' k, polname::text n from pg_policy where coalesce(pg_get_expr(polqual,polrelid),'') || coalesce(pg_get_expr(polwithcheck,polrelid),'') ~ $1
    union all select 'default', adrelid::regclass || '.' || adnum from pg_attrdef where pg_get_expr(adbin,adrelid) ~ $1
    union all select 'check', conname::text from pg_constraint where contype = 'c' and pg_get_constraintdef(oid) ~ $1
    union all select 'index', indexrelid::regclass::text from pg_index where coalesce(pg_get_expr(indexprs,indrelid),'') || coalesce(pg_get_expr(indpred,indrelid),'') ~ $1
    union all select 'view', viewname::text from pg_views where schemaname = 'public' and definition ~ $1`, [RE]);
  assert.deepEqual(exprs, [], 'no policy, default, check, index or view uses a helper');
  // 2. The only non-trigger dependents are other functions' bodies; list them: exactly these two call ccu_add_month, nothing calls the others. A new caller makes this fail, so it is looked at.
  const callers = await db.q(`select h.n helper, p.proname caller, p.prosecdef secdef from unnest($1::text[]) h(n) join pg_proc p on p.pronamespace = 'public'::regnamespace and p.prosrc ~ ('\\m' || h.n || '\\M') and p.proname <> h.n order by 1, 2`, [HELPERS]);
  assert.deepEqual(callers.map((c) => `${c.helper}<-${c.caller}`), ['ccu_add_month<-ccu_legacy_chain_end', 'ccu_add_month<-ccu_replay_web']);
  assert.ok(callers.every((c) => c.secdef === false), 'both callers are invoker-rights, so they run as whoever calls them (the server)');
  // 3. Walk UP the call chain: every function that (transitively) reaches ccu_add_month is itself unreachable by anon/authenticated, so no browser request can get there.
  const all = await db.q(`select p.proname, p.prosrc, has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u, has_function_privilege('service_role', p.oid, 'execute') s from pg_proc p where p.pronamespace = 'public'::regnamespace`);
  const reach = new Set(['ccu_add_month']); let grew = true;
  while (grew) { grew = false; for (const f of all) if (!reach.has(f.proname) && [...reach].some((n) => new RegExp('\\b' + n + '\\b').test(f.prosrc))) { reach.add(f.proname); grew = true; } }
  const exposed = all.filter((f) => reach.has(f.proname) && f.proname !== 'ccu_add_month' && (f.a || f.u)).map((f) => f.proname);
  assert.deepEqual(exposed, [], 'no function that leads to ccu_add_month is executable by anon or authenticated');
  assert.ok(reach.size >= 3, 'the walk found the chain (ccu_add_month, its two callers and what calls them)');
  assert.ok(all.filter((f) => reach.has(f.proname)).every((f) => f.s), 'and the server role can run every one of them');
  // 4. The helper that is also a trigger function fires for writers that hold no EXECUTE on it. Every table carrying one of these triggers is listed; none lets a browser role write.
  const trig = await db.q(`select t.tgrelid::regclass::text tbl, has_table_privilege('authenticated', t.tgrelid, 'insert,update,delete') w1, has_table_privilege('anon', t.tgrelid, 'insert,update,delete') w2 from pg_trigger t join pg_proc p on p.oid = t.tgfoid where not t.tgisinternal and p.proname = any($1)`, [HELPERS]);
  assert.ok(trig.length >= 10, 'triggers found'); assert.deepEqual(trig.filter((x) => x.w1 || x.w2).map((x) => x.tbl), [], 'no table with one of these triggers is writable by a browser role');
  // 5. Static: no browser code calls these as RPC (the site makes no .rpc call at all; its only table reads are beta_access and the three ccu_config columns).
  const root = resolve(HERE, '../../critical-care-universe');
  const files = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === 'vendor' || e.name === 'node_modules') continue; const f = resolve(d, e.name); e.isDirectory() ? walk(f) : /\.(js|html|mjs)$/.test(e.name) && files.push(f); } };
  walk(root); assert.ok(files.length > 5, 'browser files were scanned');
  const hits = files.filter((f) => new RegExp(`\\.rpc\\(\\s*['"\`](${RE})`).test(readFileSync(f, 'utf8')) || new RegExp(`['"\`/](${RE})['"\`(]`).test(readFileSync(f, 'utf8')));
  assert.deepEqual(hits, [], 'no browser file names a helper');
  await db.close();
});

test('FC-5. LOCAL SIMULATION: a purchase still works end to end after both migrations (embedded PostgreSQL + fake Razorpay in live-mode simulation)', async () => {
  const db = await freshDb(); await db.q(FB); await db.q(FC);
  const fp = fakeRazorpay(); fp.state.mode = 'live'; const w = wire(db, fp); const u = await db.user();
  const b = await buy(db, fp, w, u); assert.equal(b.result.ok, true);
  assert.equal((await db.q(`select count(*)::int n from user_subscriptions where user_id=$1 and platform='web' and expiry_date > now()`, [u]))[0].n, 1);
  await db.close();
});
