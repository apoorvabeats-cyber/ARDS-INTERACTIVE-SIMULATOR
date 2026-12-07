// Test host for the admin page. The REAL supabase/functions/admin-access/index.ts (bundled with its shared modules) runs over a REAL PostgreSQL carrying the REAL migration,
// talking to a FAKE Razorpay (no network, nothing real is ever called). Run as a normal user (PostgreSQL will not start as root):  node host.mjs [port]
// Control endpoints (test only): POST /__reset {accounts:[...]}  POST /__rzp {...}  GET /__state
import http from 'node:http';
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { legacyDb, migrationSql, stopServer } from '../db/harness.mjs';
import { fakeRazorpay, PRICE } from '../db/support.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '..', '..'), PORT = Number(process.argv[2] || 8793);
const ORIGIN = 'http://127.0.0.1:8791';          // the origin of the pages under test (the static server of the Python runner)
const USERS = {
  admin: { id: '00000000-0000-4000-8000-0000000000a1', email: 'admin@ccu.example', email_confirmed_at: '2026-01-01T00:00:00Z' },
  doctor: { id: '00000000-0000-4000-8000-0000000000d1', email: 'doctor@ccu.example', email_confirmed_at: '2026-01-01T00:00:00Z' },
  unverified: { id: '00000000-0000-4000-8000-0000000000e1', email: 'admin@ccu.example', email_confirmed_at: null },
};
const env = { SUPABASE_URL: 'http://fake.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fake-service-key', ADMIN_EMAILS: 'admin@ccu.example', ALLOWED_ORIGINS: ORIGIN, TRIAL_PEPPER: 'test-pepper', RAZORPAY_KEY_ID: 'rzp_test_FAKE', RAZORPAY_KEY_SECRET: 'fake-secret', RAZORPAY_PLAN_ID: 'plan_TEST' };
let handler = null;
globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
const T = { db: null, fp: null, delay: 0, hits: {}, userByToken: (tok) => { const k = String(tok).split('.').pop(); return USERS[k] ? { ...USERS[k] } : null; } };
globalThis.__CCU_TEST__ = T;

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {                       // the ONLY outbound calls the function makes in these tests; anything else is refused
  const u = String(url);
  if (u.startsWith('https://api.razorpay.com/v1')) {
    const path = u.slice('https://api.razorpay.com/v1'.length), method = (init.method || 'GET').toUpperCase();
    if (T.delay) await new Promise((r) => setTimeout(r, T.delay));
    const r = method === 'GET' ? await T.fp.provider.get(path) : await T.fp.provider.post(path, init.body ? JSON.parse(init.body) : {});
    return new Response(JSON.stringify(r.data ?? {}), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{"error":"blocked in tests"}', { status: 503 });
};

mkdirSync(join(HERE, '.build'), { recursive: true });
await build({
  entryPoints: [join(ROOT, 'supabase/functions/admin-access/index.ts')], outfile: join(HERE, '.build/admin-access.mjs'), bundle: true, format: 'esm', platform: 'node', logLevel: 'error',
  plugins: [{ name: 'deno-npm', setup(b) {
    b.onResolve({ filter: /^npm:@supabase\// }, () => ({ path: join(HERE, 'fake-supabase.mjs') }));
    b.onResolve({ filter: /^npm:jsrsasign/ }, () => ({ path: pathToFileURL(join(ROOT, 'tests/db/node_modules/jsrsasign/lib/jsrsasign.js')).href, external: true }));
    b.onResolve({ filter: /^npm:@apple\/app-store-server-library/ }, () => ({ path: pathToFileURL(join(ROOT, 'tests/db/node_modules/@apple/app-store-server-library/dist/index.js')).href, external: true }));
  } }],
});
await import(pathToFileURL(join(HERE, '.build/admin-access.mjs')).href);       // registers the handler through Deno.serve
const { wire, buy } = await import('../db/support.mjs');

async function reset(spec = {}) {
  if (T.db) await T.db.close();
  T.db = await legacyDb(); T.fp = fakeRazorpay(); T.delay = 0; T.hits = {};
  const db = T.db, out = { accounts: [] }; let n = 0;
  const id = (p) => p + '_AdmUi' + String(++n).padStart(8, '0');
  for (const a of spec.accounts ?? []) {                                  // legacy accounts: paid twice, auto-renew shown on, mandate not yet verified
    const u = await db.user(a.email || `person${n + 1}@example.com`), ref = id('sub');
    for (let i = 0; i < 2; i++) await db.q(`insert into payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, created_at, updated_at)
      values ($1,$1,'razorpay',$2,$3,$4,'captured','CCU_MONTHLY',$3,'captured',0, now() - ($5 || ' days')::interval, now() - ($5 || ' days')::interval)`, [u, id('pay'), ref, PRICE, String(3 + (1 - i) * 30)]);
    await db.q(`insert into user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, subscription_status, mandate_status, auto_renew_status, expiry_date, verification_status)
      values ($1,$1,'web','CCU_MONTHLY',$2,'active','none',true, now() + interval '27 days','verified')`, [u, ref]);
    if (a.provider === 'missing') { /* the provider does not know it */ } else if (a.provider) T.fp.state.subs[ref] = { id: ref, status: a.provider, plan_id: 'plan_X', paid_count: 2, customer_id: 'cust_PRIVATE', notes: { email: 'private@example.com' } };
    out.accounts.push({ user_id: u, ref });
  }
  const c = await db.pool.connect(); try { await c.query(migrationSql()); } finally { c.release(); }
  if (spec.purchase) {                                                      // a real website purchase through the real flow, then the provider refunds it (the webhook is "lost")
    const w = wire(db, T.fp), u = await db.user('buyer@example.com'), b = await buy(db, T.fp, w, u);
    out.purchase = { user_id: u, payment_id: b.paymentId, order_id: b.orderId };
    if (spec.purchase === 'refunded') T.fp.state.refund(b.paymentId);
  }
  if (spec.unapplied) {                                                     // the provider captured a payment for an order we created, but the verification never ran
    const w = wire(db, T.fp), u = await db.user('late@example.com');
    const co = await w.flow.beginCheckout(w.deps, { userId: u, email: 'late@example.com', mode: 'one_time', body: {} });
    const p = T.fp.state.capture({ order_id: co.body.order_id, amount: PRICE, notes: { user_id: u } });
    await db.q(`update payment_transactions set payment_status = 'captured', transaction_id = $2, captured_at = now(), settlement_status = 'captured' where order_id = $1`, [co.body.order_id, p.id]);          // our ledger knows the capture; access was never applied
    out.unapplied = { user_id: u, payment_id: p.id, order_id: co.body.order_id };
  }
  return out;
}
const state = async () => {
  const q = T.db.q;
  return {
    mandates: await q(`select provider_ref ref, status, provider_status, reconcile_required, last_error from payment_mandates order by id`),
    events: await q(`select m.provider_ref ref, e.event, e.detail from payment_mandate_events e join payment_mandates m on m.id = e.mandate_id order by e.id`),
    audit: await q(`select actor, action, target, detail from access_audit_log order by id`),
    subscriptions: await q(`select user_id, subscription_status, auto_renew_status, mandate_status, expiry_date from user_subscriptions order by id`),
    provider_calls: T.fp.state.calls, provider_subs: T.fp.state.subs, hits: T.hits,
  };
};
const body = (req) => new Promise((res) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => res(s)); });

const server = http.createServer(async (req, res) => {
  const send = (st, o, h = {}) => { res.writeHead(st, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
  try {
    const url = new URL(req.url, 'http://x'), raw = await body(req);
    if (url.pathname === '/__reset') return send(200, await reset(raw ? JSON.parse(raw) : {}));
    if (url.pathname === '/__state') return send(200, await state());
    if (url.pathname === '/__rzp') { const o = JSON.parse(raw || '{}'); if (o.sub) T.fp.state.subs[o.ref] = o.sub; for (const k of ['cancelFailures', 'readFailures']) if (k in o) T.fp.state[k] = o[k]; if ('delay' in o) T.delay = o.delay; if (o.delete) delete T.fp.state.subs[o.delete]; if (o.refund) T.fp.state.refund(o.refund); return send(200, { ok: true }); }
    if (url.pathname === '/__health') return send(200, { ok: true });
    if (url.pathname === '/functions/v1/admin-access') {
      let act = ''; try { act = String(JSON.parse(raw || '{}').action ?? ''); } catch {}
      if (req.method === 'POST') T.hits[act] = (T.hits[act] ?? 0) + 1;
      const r = await handler(new Request('http://fake.invalid/functions/v1/admin-access', { method: req.method, headers: req.headers, body: req.method === 'POST' ? raw : undefined }));
      const h = {}; r.headers.forEach((v, k) => (h[k] = v)); res.writeHead(r.status, h); return res.end(await r.text());
    }
    send(404, { error: 'not found' });
  } catch (e) { send(500, { error: String(e?.message ?? e) }); }
});
server.listen(PORT, '127.0.0.1', () => console.log('READY ' + PORT));
const stop = async () => { server.close(); try { if (T.db) await T.db.close(); } catch {} await stopServer(); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
void realFetch;
