// Starts a REAL PostgreSQL (embedded), applies the REAL migrations unchanged, and gives each test file its own copy of the migrated database.
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL = (p) => readFileSync(join(HERE, p), 'utf8');
let server = null, dir = null, port = 0, base = null;
const pools = new Set();                       // every pool opened by freshDb: all are ended before the server is stopped, so no connection is left to be cut off by the shutdown
const PW = 'pw';
/** Stand-in for what ccu-staging's baseline (staging_00) provides and F-C needs: the sign-up function. The trigger that calls it on auth.users is added only by the tests that exercise sign-up (SIGNUP_TRIGGER),
 *  so the other tests, which insert their own beta_access rows, are unaffected. */
export const SIGNUP_FN = `create function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.beta_access (user_id, email, access_status) values (new.id, new.email, 'pending') on conflict (user_id) do nothing;
  return new;
end; $$;`;
export const SIGNUP_TRIGGER = `create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();`;
/** Staging migrations applied after the payment-integrity chain, in order: F-B (staging_08), F-C (staging_09), F-G (staging_10), search_path (staging_11). */
export const HARDENING = ['ccu-config-column-privileges.sql', 'ccu-helper-function-privileges.sql', 'ccu-replay-order-fg.sql', 'ccu-search-path-fix.sql'];

export async function startServer() {
  if (server) return;
  if (process.getuid && process.getuid() === 0) throw new Error('PostgreSQL will not run as root. Run these tests as a normal user (see tests/db/README.md).');
  dir = mkdtempSync(join(tmpdir(), 'ccu-pg-'));
  port = 54000 + Math.floor(Math.random() * 900);
  server = new EmbeddedPostgres({ databaseDir: join(dir, 'data'), user: 'postgres', password: PW, port, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise(); await server.start();
  const admin = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'postgres' });
  await admin.connect(); await admin.query('create database ccu_legacy'); await admin.end();          // what production looks like BEFORE this change
  const l = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'ccu_legacy' });
  await l.connect(); await l.query(SQL('bootstrap.sql')); await l.query(SQL('../../supabase/sql/ccu-access-migration.sql')); await l.end();
  const admin2 = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'postgres' });
  await admin2.connect(); await admin2.query('create database ccu_template template ccu_legacy'); await admin2.end();
  const t = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'ccu_template' });
  await t.connect();
  await t.query(SQL('../../supabase/sql/ccu-payment-integrity-migration.sql'));                          // the migration under test, applied unchanged
  await t.query(SQL('../../supabase/sql/ccu-razorpay-environment-isolation.sql'));                       // D3: Razorpay test/live isolation, applied after it, unchanged
  await t.end();
  // The same chain plus the staging hardening migrations in the order they were applied to ccu-staging (staging_08..staging_11). freshDb() uses this by default;
  // freshDb('ccu_template') is the database BEFORE them, for the tests that compare before and after.
  const admin3 = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'postgres' });
  await admin3.connect(); await admin3.query('create database ccu_template_hardened template ccu_template'); await admin3.end();
  const h = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'ccu_template_hardened' });
  await h.connect();
  await h.query(SIGNUP_FN);
  for (const f of HARDENING) await h.query(SQL('../../supabase/sql/' + f));
  await h.end();
  base = true;
}
export async function stopServer() {
  if (!server) return;
  for (const p of pools) { try { await p.end(); } catch {} }
  pools.clear();
  const s = server; server = null;
  try { await s.stop(); } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

let n = 0;
/** A fresh migrated database (default: with the staging hardening migrations; pass 'ccu_template' for the chain without them). Returns { pool, q, rpc, user, close }. */
export async function freshDb(template = 'ccu_template_hardened') {
  await startServer();
  const name = 'ccu_t' + (++n) + '_' + Math.floor(Math.random() * 1e6);
  const admin = new pg.Client({ host: 'localhost', port, user: 'postgres', password: PW, database: 'postgres' });
  await admin.connect(); await admin.query(`create database ${name} template ${template}`); await admin.end();
  const pool = new pg.Pool({ host: 'localhost', port, user: 'postgres', password: PW, database: name, max: 8 });
  pool.on('error', () => {});                  // an idle connection cut off by shutdown is not a test failure
  pools.add(pool);
  const q = (text, params) => pool.query(text, params).then((r) => r.rows);
  /** Same call shape as supabase-js db.rpc(name, args): named arguments, the function's jsonb result back. Throws on a database error, like the Edge Functions do. */
  const rpc = async (fn, args = {}) => {
    const keys = Object.keys(args);
    const sql = `select public.${fn}(${keys.map((k, i) => `${k} := $${i + 1}`).join(', ')}) as r`;
    const r = await pool.query(sql, keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])));
    return r.rows[0].r;
  };
  let u = 0;
  const user = async (email) => { const id = (await q(`insert into auth.users (email) values ($1) returning id`, [email || `u${++u}@example.com`]))[0].id; return id; };
  return { pool, q, rpc, user, close: async () => { pools.delete(pool); await pool.end(); } };
}

/** The database as it is in production TODAY (before the payment-integrity migration). */
export const legacyDb = () => freshDb('ccu_legacy');
export const migrationSql = () => SQL('../../supabase/sql/ccu-payment-integrity-migration.sql');
export const isolationSql = () => SQL('../../supabase/sql/ccu-razorpay-environment-isolation.sql');
