// The "outside world" for the bundle execution tests, all local and fake:
//   * a Supabase look-alike in front of the REAL migrated PostgreSQL (PostgREST-style table calls, rpc, and GoTrue user lookups) -- the SQL functions that run are the real ones;
//   * fake Razorpay / Google Play / Apple App Store Server API, driven by the same fakes the DB tests use, with switches to make any call time out, fail or answer wrongly.
// It records only host + method + path of provider calls (never headers or bodies), so nothing secret can end up in a log.
import { createServer } from 'node:http';
import { fakeRazorpay, fakeStores } from '../db/support.mjs';

const COLS = /^[a-z_][a-z0-9_]*$/;
const TABLES = new Set(['access_audit_log', 'beta_access', 'ccu_config', 'ccu_deployment', 'payment_events', 'trial_email_ledger', 'user_subscriptions', 'user_trials', 'payment_transactions', 'store_periods', 'store_env_rejections']);
const json = (res, status, body, headers = {}) => { const t = body === undefined ? '' : JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(t); };
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); });

export async function startWorld(db) {
  const st = { tokens: new Map(), fp: fakeRazorpay(), fs: fakeStores(), log: [], rules: [], tokeninfo: null, restFault: null, appleApi: () => ({ status: 404, body: { errorCode: 4040010, errorMessage: 'Transaction id not found.' } }) };
  /** Make matching provider calls misbehave. answer: {fake:'timeout'|'network'} | {status, body}. times: how many calls it applies to (default: all until cleared). */
  st.when = (match, answer, times = Infinity) => { const rule = { match, answer, times }; st.rules.push(rule); return rule; };
  st.clear = () => { st.rules.length = 0; };
  st.calls = (host, re) => st.log.filter((c) => (!host || c.host === host) && (!re || re.test(c.path)));

  async function supabase(req, res, url, body) {
    const p = url.pathname;
    if (p === '/auth/v1/user' || p.startsWith('/auth/v1/admin/users/')) {
      const id = p.startsWith('/auth/v1/admin/users/') ? p.split('/').pop() : st.tokens.get((req.headers.authorization || '').replace(/^Bearer\s+/i, ''))?.id;
      if (!id) return json(res, 401, { code: 401, msg: 'invalid JWT' });
      const r = await db.q(`select id, email from auth.users where id = $1`, [id]).catch(() => []);
      if (!r[0]) return json(res, 404, { code: 404, msg: 'not found' });
      return json(res, 200, { id: r[0].id, aud: 'authenticated', role: 'authenticated', email: r[0].email, email_confirmed_at: new Date().toISOString(), app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() });
    }
    const rpc = p.match(/^\/rest\/v1\/rpc\/([a-z_0-9]+)$/);
    try {
      if (rpc) { const out = await db.rpc(rpc[1], body ? JSON.parse(body) : {}); return json(res, 200, out === undefined ? null : out); }
      const t = p.match(/^\/rest\/v1\/([a-z_]+)$/);
      if (!t || !TABLES.has(t[1])) return json(res, 404, { message: 'unknown table', code: 'PGRST205' });
      const table = t[1], where = [], params = [];
      const fault = st.restFault && st.restFault.table === table && st.restFault.method === req.method ? st.restFault : null;
      if (fault) { if (fault.once) st.restFault = null; return json(res, fault.status ?? 400, fault.body); }               // a database failure whose message quotes the row, like a real unique-violation does
      for (const [k, v] of url.searchParams) { if (['select', 'limit', 'order', 'columns', 'on_conflict'].includes(k)) continue; const m = /^eq\.(.*)$/.exec(v); if (!COLS.test(k) || !m) return json(res, 400, { message: 'unsupported filter', code: 'PGRST100' }); params.push(m[1]); where.push(`t.${k} = $${params.length}`); }
      const W = where.length ? ' where ' + where.join(' and ') : '';
      if (req.method === 'GET') { const lim = Number(url.searchParams.get('limit')); const r = await db.q(`select to_jsonb(t) as r from public.${table} t${W}${lim > 0 ? ' limit ' + lim : ''}`, params); return json(res, 200, r.map((x) => x.r)); }
      if (req.method === 'POST') { const b = JSON.parse(body); const rows = Array.isArray(b) ? b : [b], cols = Object.keys(rows[0] || {}); if (!cols.every((k) => COLS.test(k))) return json(res, 400, { message: 'bad column', code: 'PGRST100' });
        await db.q(`insert into public.${table} (${cols.join(', ')}) select ${cols.join(', ')} from jsonb_populate_recordset(null::public.${table}, $1::jsonb)`, [JSON.stringify(rows)]); return json(res, 201, undefined); }
      if (req.method === 'PATCH') {
        const b = JSON.parse(body), keys = Object.keys(b); if (!keys.every((k) => COLS.test(k))) return json(res, 400, { message: 'bad column', code: 'PGRST100' });
        const base = params.length; const sets = keys.map((k) => `${k} = r.${k}`).join(', ');
        const rows = await db.q(`update public.${table} t set ${sets} from jsonb_populate_record(null::public.${table}, $${base + 1}::jsonb) r${W} returning to_jsonb(t) as r`, [...params, JSON.stringify(b)]);
        return /return=representation/.test(req.headers.prefer || '') ? json(res, 200, rows.map((x) => x.r)) : json(res, 204, undefined);
      }
      return json(res, 405, { message: 'method' });
    } catch (e) { return json(res, 400, { message: String(e.message).slice(0, 200), code: e.code || 'XX000' }); }
  }

  /** A private bucket like Supabase's: objects exist only if put there; links are issued per object with an expiry; nothing is readable without a valid, unexpired link. Records what was asked (never a token). */
  st.objects = new Map(); st.signLog = []; st.links = new Map();
  async function storage(req, res, url, body) {
    const p = url.pathname.replace(/^\/storage\/v1/, '');
    let m;
    if ((m = p.match(/^\/object\/sign\/([^/]+)\/(.+)$/)) && req.method === 'POST') {
      const [, bucket, key] = m, expiresIn = JSON.parse(body || '{}').expiresIn, auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      st.signLog.push({ bucket, key: decodeURIComponent(key), expiresIn, serviceKey: auth === st.serviceKey });
      if (!st.serviceKey || auth !== st.serviceKey) return json(res, 400, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' });
      if (!st.objects.has(bucket + '/' + decodeURIComponent(key))) return json(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      const tok = 'lnk' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); st.links.set(tok, { bucket, key: decodeURIComponent(key), until: Date.now() + (Number(expiresIn) || 0) * 1000 });
      return json(res, 200, { signedURL: `/object/sign/${bucket}/${key}?token=${tok}` });
    }
    if ((m = p.match(/^\/object\/sign\/([^/]+)\/(.+)$/)) && req.method === 'GET') {
      const l = st.links.get(url.searchParams.get('token') || ''), [, bucket, key] = m;
      if (!l || l.bucket !== bucket || l.key !== decodeURIComponent(key) || l.until < Date.now()) return json(res, 400, { statusCode: '400', error: 'InvalidJWT', message: 'invalid or expired link' });
      res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(st.objects.get(bucket + '/' + l.key));
    }
    return json(res, 404, { message: 'unsupported storage call' });
  }
  async function provider(req, res, url, body) {
    const [, , host, ...rest] = url.pathname.split('/');            // /providers/<host>/<path...>
    const path = '/' + rest.join('/');
    st.log.push({ host, method: req.method, path: path.replace(/(tokens\/)[^/:]+/, '$1<token>').replace(/id_token=[^&]+/, 'id_token=<redacted>') });
    const rule = st.rules.find((r) => r.times > 0 && r.match({ host, method: req.method, path, query: url.search }));
    if (rule) { rule.times--; if (rule.answer.fake) return json(res, 200, {}, { 'x-fake': rule.answer.fake }); if (rule.answer.raw !== undefined) { res.writeHead(rule.answer.status, { 'content-type': 'text/html' }); return res.end(rule.answer.raw); } return json(res, rule.answer.status, rule.answer.body ?? {}); }
    const send = (r) => json(res, r.status, r.data ?? {});
    if (host === 'api.razorpay.com') { const p = path.replace(/^\/v1/, ''); return send(req.method === 'GET' ? await st.fp.provider.get(p) : await st.fp.provider.post(p, body ? JSON.parse(body) : {})); }
    if (host === 'oauth2.googleapis.com' && path === '/token') return json(res, 200, { access_token: 'fake-access', expires_in: 3600, token_type: 'Bearer' });
    if (host === 'oauth2.googleapis.com' && path === '/tokeninfo') return json(res, 200, st.tokeninfo ? st.tokeninfo(url.searchParams.get('id_token')) : { error: 'invalid_token' });
    if (host === 'androidpublisher.googleapis.com') {
      let m;
      if ((m = path.match(/\/purchases\/subscriptionsv2\/tokens\/([^/]+)$/))) return send(await st.fs.google.subscription(decodeURIComponent(m[1])));
      if ((m = path.match(/\/orders\/([^/]+)$/))) return send(await st.fs.google.order(decodeURIComponent(m[1])));
      if ((m = path.match(/\/purchases\/subscriptions\/([^/]+)\/tokens\/([^/:]+):acknowledge$/))) { await st.fs.google.acknowledge(decodeURIComponent(m[1]), decodeURIComponent(m[2])); return json(res, 200, {}); }
      return json(res, 404, {});
    }
    if (host.startsWith('api.storekit')) { const r = st.appleApi({ host, path }); return json(res, r.status, r.body); }
    return json(res, 404, {});
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x'), body = await readBody(req);
      if (url.pathname.startsWith('/providers/')) return await provider(req, res, url, body);
      if (url.pathname.startsWith('/storage/v1/')) return await storage(req, res, url, body);
      return await supabase(req, res, url, body);
    } catch (e) { json(res, 500, { message: String(e.message).slice(0, 200) }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  st.port = server.address().port; st.origin = 'http://127.0.0.1:' + st.port;
  st.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  /** A signed-in caller: returns the bearer token the function will validate against /auth/v1/user. */
  st.login = (userId) => { const t = 'tok-' + userId + '-' + Math.random().toString(36).slice(2); st.tokens.set(t, { id: userId }); return t; };
  return st;
}
