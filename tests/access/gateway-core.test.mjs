// The premium gateway's decisions, with a fake server and fake private storage. These prove what the gateway DOES with each server answer:
// who gets bytes, who gets a redirect or an error, what is never cached, and that it never falls back to a public copy once the move is finished.
// They do not prove the server (tests/runtime/bundle-exec.test.mjs runs the real get-asset-url) or the browser (tests/access/gateway-browser.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const G = require('../../critical-care-universe/auth/gateway-core.js');
const SET = new Set(['ABG_Photo_Interpreter_Simulator.html', 'sim/engine.js', 'models/body.glb', 'neuro/index.html', 'xrays/aneurysm.jpg', 'audio/ambient.wav', 'critical-care-universe/universe/videos/9ae30927.mp4', 'Hypoxic Patient v22.html', 'dir/page.html']);
const BODY = (p) => new TextEncoder().encode('FILE:' + p);

/** A fake server + fake private storage. verdict: what get-asset-url answers for the CURRENT account. */
function world(over = {}) {
  const w = { verdict: { status: 200 }, token: 'tok-1', clock: 1000000, linkCalls: [], storageCalls: [], storageStatus: 200, missing: new Set(), ...over };
  w.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.endsWith('/get-asset-url')) {
      const body = JSON.parse(init.body), h = init.headers || {};
      w.linkCalls.push({ paths: body.paths, auth: h.Authorization, credentials: init.credentials });
      if (w.verdict.status !== 200) return new Response(JSON.stringify({ error: w.verdict.error || 'x' }), { status: w.verdict.status });
      const urls = {}; for (const p of body.paths) if (!w.missing.has(p)) urls[p] = 'https://storage.example/sign/' + encodeURIComponent(p) + '?t=' + w.linkCalls.length;
      return Object.keys(urls).length ? new Response(JSON.stringify({ ok: true, expiresInSeconds: 60, urls }), { status: 200 }) : new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    }
    const p = decodeURIComponent(new URL(url).pathname.replace('/sign/', ''));
    w.storageCalls.push({ url, range: (init.headers || {}).Range, credentials: init.credentials });
    if (w.storageStatus !== 200) return new Response('denied', { status: w.storageStatus });
    const full = BODY(p), r = (init.headers || {}).Range && /bytes=(\d+)-(\d*)/.exec(init.headers.Range);
    if (r) { const a = +r[1], b = r[2] ? +r[2] : full.length - 1; return new Response(full.slice(a, b + 1), { status: 206, headers: { 'content-range': `bytes ${a}-${b}/${full.length}`, 'content-length': String(b - a + 1), 'content-type': 'text/plain' } }); }
    return new Response(full, { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(full.length) } });
  };
  return w;
}
const gw = (w, mode = 'strict', extra = {}) => G.create({ fetch: (u, o) => w.fetch(u, o), now: () => w.clock, getCredentials: async () => (w.token ? { token: w.token, functionsUrl: 'https://proj.supabase.co/functions/v1', anonKey: 'anon' } : null), loginUrl: 'https://site.example/critical-care-universe/', mode, ...extra });
const req = (path, o = {}) => { const r = new Request('https://site.example' + path, { method: o.method || 'GET', headers: o.headers || {} }); if (o.nav) Object.defineProperty(r, 'mode', { value: 'navigate' }); return r; };
const text = (r) => r.text();

test('address forms: exact, directory, extensionless, query string ignored, spaces; case-sensitive like GitHub Pages', () => {
  assert.equal(G.resolve('/ABG_Photo_Interpreter_Simulator.html', SET), 'ABG_Photo_Interpreter_Simulator.html');
  assert.equal(G.resolve('/neuro/', SET), 'neuro/index.html'); assert.equal(G.resolve('/neuro', SET), 'neuro/index.html');
  assert.equal(G.resolve('/ABG_Photo_Interpreter_Simulator', SET), 'ABG_Photo_Interpreter_Simulator.html');
  assert.equal(G.resolve('/Hypoxic%20Patient%20v22.html', SET), 'Hypoxic Patient v22.html');
  assert.equal(new URL('https://x/sim/engine.js?v=20261207').pathname, '/sim/engine.js'); assert.equal(G.resolve('/sim/engine.js', SET), 'sim/engine.js');
  assert.equal(G.resolve('/abg_photo_interpreter_simulator.html', SET), null, 'case differs: a different address');
  assert.equal(G.resolve('/sub/sim/engine.js', SET, '/sub/'), 'sim/engine.js'); assert.equal(G.resolve('/sim/engine.js', SET, '/sub/'), null);
  assert.equal(G.resolve('/critical-care-universe/index.html', SET), null, 'public pages are not premium');
});
test('address tricks never reach a premium file by an unexpected spelling, and never escape', () => {
  for (const bad of ['/sim/../sim/engine.js', '/sim/%2e%2e/sim/engine.js', '/sim/%2E%2E/sim/engine.js', '/sim//engine.js', '/sim/engine.js%00', '/sim%5Cengine.js', '/sim\\engine.js', '/sim/%252e%252e/engine.js', '/%2e/sim/engine.js', '/sim/./engine.js'])
    assert.equal(G.resolve(bad, SET), null, bad);
  assert.equal(G.normalize('/x', '/y/'), null);
});
test('MIME types come from the gateway table, not from storage (private storage serves pages as text/plain)', () => {
  assert.equal(G.mimeFor('a/b.html'), 'text/html; charset=utf-8'); assert.equal(G.mimeFor('x.glb'), 'model/gltf-binary'); assert.equal(G.mimeFor('x.mp4'), 'video/mp4'); assert.equal(G.mimeFor('x.js'), 'text/javascript; charset=utf-8');
  assert.equal(G.mimeFor('x.unknown'), 'application/octet-stream'); assert.equal(G.mimeFor('noext'), 'application/octet-stream');
});

test('anonymous: no session means no link request, no bytes; a page gets sent to sign in, a file gets 401; nothing is cacheable', async () => {
  const w = world({ token: null }), g = gw(w);
  const nav = await g.handle(req('/ABG_Photo_Interpreter_Simulator.html', { nav: true }), SET, '/');
  assert.equal(nav.status, 302); assert.equal(nav.headers.get('location'), 'https://site.example/critical-care-universe/'); assert.match(nav.headers.get('cache-control'), /no-store/);
  for (const p of ['/sim/engine.js', '/models/body.glb', '/critical-care-universe/universe/videos/9ae30927.mp4', '/audio/ambient.wav', '/xrays/aneurysm.jpg']) {
    const r = await g.handle(req(p), SET, '/'); assert.equal(r.status, 401, p); assert.match(r.headers.get('cache-control'), /no-store/); assert.ok(!(await text(r)).includes('FILE:'));
  }
  assert.equal(w.linkCalls.length, 0, 'no session: the server is not even asked'); assert.equal(w.storageCalls.length, 0);
});
test('signed in but not entitled (402 none/expired/cancelled, 403 trial not running): nothing is fetched from storage', async () => {
  for (const [status, error] of [[402, 'subscription_required'], [403, 'trial_not_running']]) {
    const w = world({ verdict: { status, error } }), g = gw(w);
    const r = await g.handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, status); assert.equal((await r.json()).error, error);
    const n = await g.handle(req('/neuro/', { nav: true }), SET, '/'); assert.equal(n.status, 302);
    assert.equal(w.storageCalls.length, 0, 'no link, no storage read');
  }
});
test('entitled: the bytes arrive with the right type, no-store, nosniff; HEAD has no body; a non-premium address is left alone', async () => {
  const w = world(), g = gw(w);
  const r = await g.handle(req('/ABG_Photo_Interpreter_Simulator.html', { nav: true }), SET, '/');
  assert.equal(r.status, 200); assert.equal(await text(r), 'FILE:ABG_Photo_Interpreter_Simulator.html');
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8'); assert.match(r.headers.get('cache-control'), /no-store/); assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('accept-ranges'), 'bytes');
  const h = await g.handle(req('/sim/engine.js', { method: 'HEAD' }), SET, '/'); assert.equal(h.status, 200); assert.equal(await text(h), '');
  assert.equal(await g.handle(req('/critical-care-universe/index.html'), SET, '/'), null);
  assert.equal(w.linkCalls[0].auth, 'Bearer tok-1'); assert.equal(w.linkCalls[0].credentials, 'omit');
  assert.ok(w.storageCalls.every((c) => c.credentials === 'omit'), 'storage requests carry no cookies');
});
test('Range requests (video, audio on iPhone Safari) are passed through: 206 with Content-Range and the right length', async () => {
  const w = world(), g = gw(w), p = '/critical-care-universe/universe/videos/9ae30927.mp4';
  const r = await g.handle(req(p, { headers: { Range: 'bytes=5-9' } }), SET, '/');
  assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), 'bytes 5-9/' + BODY('critical-care-universe/universe/videos/9ae30927.mp4').length); assert.equal(r.headers.get('content-length'), '5'); assert.equal(r.headers.get('content-type'), 'video/mp4');
  assert.equal(w.storageCalls.at(-1).range, 'bytes=5-9');
});
test('only GET and HEAD are served', async () => {
  const w = world(), g = gw(w); const r = await g.handle(req('/sim/engine.js', { method: 'POST' }), SET, '/'); assert.equal(r.status, 405); assert.equal(w.linkCalls.length, 0);
});

test('transition mode: a file not in private storage yet still works from its public copy; strict mode: "not found", never public', async () => {
  const wt = world({ missing: new Set(['sim/engine.js']) });
  assert.equal(await gw(wt, 'transition').handle(req('/sim/engine.js'), SET, '/'), null, 'transition: the caller uses the public copy');
  const ws = world({ missing: new Set(['sim/engine.js']) });
  const r = await gw(ws, 'strict').handle(req('/sim/engine.js'), SET, '/'); assert.ok(r, 'strict never falls through to the network'); assert.equal(r.status, 404);
});
test('server or network trouble is a retryable 503 in BOTH modes, never a public fallback and never an open door', async () => {
  for (const mode of ['transition', 'strict']) {
    for (const verdict of [{ status: 500 }, { status: 502 }, { status: 503 }]) { const r = await gw(world({ verdict }), mode).handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, 503, mode + verdict.status); }
    const w = world(); w.fetch = async () => { throw new Error('offline'); };
    const r = await gw(w, mode).handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, 503);
  }
});
test('a 401 from the server (session expired) clears the cached links: the next request asks again and is refused', async () => {
  const w = world(), g = gw(w); assert.equal((await g.handle(req('/sim/engine.js'), SET, '/')).status, 200); assert.equal(g.cacheSize(), 1);
  w.clock += 40000; w.verdict = { status: 401, error: 'unauthorized' };
  const r = await g.handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, 401); assert.equal(g.cacheSize(), 0);
});

test('links are reused for a few seconds only; after that the server re-checks the account: revoked beta / expired subscription / expired trial stop at once', async () => {
  const w = world(), g = gw(w);
  assert.equal((await g.handle(req('/sim/engine.js'), SET, '/')).status, 200); const n1 = w.linkCalls.length;
  assert.equal((await g.handle(req('/sim/engine.js'), SET, '/')).status, 200); assert.equal(w.linkCalls.length, n1, 'within the cache window: no new request');
  w.clock += 31000; w.verdict = { status: 402, error: 'subscription_required' };                                   // beta revoked / subscription ended meanwhile
  const r = await g.handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, 402); assert.ok(w.linkCalls.length > n1, 'the server was asked again');
  assert.ok(G.LINK_CACHE_MS <= 30000, 'a cached link never outlives 30 seconds');
});
test('sign-out forgets everything: no further premium bytes without asking the server again', async () => {
  const w = world(), g = gw(w); await g.handle(req('/sim/engine.js'), SET, '/'); assert.equal(g.cacheSize(), 1);
  g.forget(); w.token = null; const r = await g.handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, 401);
});
test('an EXPIRED or replayed signed link (storage says 403) is not used again: the gateway asks the server once more (which re-checks entitlement); a revoked account then gets nothing', async () => {
  const w = world(), g = gw(w); let first = true; const orig = w.fetch;
  w.fetch = async (u, i) => { if (!String(u).endsWith('/get-asset-url') && first) { first = false; w.verdict = { status: 402, error: 'subscription_required' }; return new Response('expired', { status: 403 }); } return orig(u, i); };
  const r = await g.handle(req('/sim/engine.js'), SET, '/'); assert.equal(r.status, 402); assert.ok(!(await text(r)).includes('FILE:'));
  // and for a still-entitled account the retry yields the file
  const w2 = world(), g2 = gw(w2); let f2 = true; const o2 = w2.fetch; w2.fetch = async (u, i) => { if (!String(u).endsWith('/get-asset-url') && f2) { f2 = false; return new Response('expired', { status: 403 }); } return o2(u, i); };
  const ok = await g2.handle(req('/sim/engine.js'), SET, '/'); assert.equal(ok.status, 200); assert.equal(w2.linkCalls.length, 2, 'one fresh link');
  // a link that keeps being refused is an error, not an endless loop
  const w3 = world({ storageStatus: 403 }); const bad = await gw(w3).handle(req('/sim/engine.js'), SET, '/'); assert.equal(bad.status, 502); assert.equal(w3.linkCalls.length, 2);
});
test('many files at once: requests are batched (at most 20 per server call), identical ones are shared', async () => {
  const big = new Set(Array.from({ length: 45 }, (_, i) => 'sim/f' + i + '.js')), w = world(), g = gw(w);
  const rs = await Promise.all([...big, ...big].map((p) => g.handle(req('/' + p), big, '/')));
  assert.ok(rs.every((r) => r.status === 200)); assert.ok(w.linkCalls.length <= 4, 'batched: ' + w.linkCalls.length); assert.ok(w.linkCalls.every((c) => c.paths.length <= G.BATCH_MAX));
  assert.equal(new Set(w.linkCalls.flatMap((c) => c.paths)).size, 45, 'each file asked for once');
});
test('one missing file does not break its neighbours in the same batch', async () => {
  const w = world({ missing: new Set(['sim/engine.js']) }), g = gw(w, 'strict');
  const [a, b] = await Promise.all([g.handle(req('/sim/engine.js'), SET, '/'), g.handle(req('/models/body.glb'), SET, '/')]); assert.equal(a.status, 404); assert.equal(b.status, 200);
});

test('the service worker file stores nothing: no Cache API, no web storage, no persisted token; it only answers addresses from the manifest', () => {
  const sw = readFileSync(new URL('../../supabase/premium/gateway-sw.phase2.js', import.meta.url), 'utf8');
  assert.ok(!/\bcaches\b/.test(sw), 'no Cache API'); assert.ok(!/localStorage|sessionStorage|indexedDB/.test(sw), 'no storage'); assert.ok(!/service_role|SERVICE_ROLE/i.test(sw));
  assert.ok(/ccu-gateway:credentials/.test(sw) && /MessageChannel/.test(sw), 'the session comes from an open page');
  const core = readFileSync(new URL('../../critical-care-universe/auth/gateway-core.js', import.meta.url), 'utf8');
  assert.ok(!/\bcaches\b|localStorage|sessionStorage|indexedDB/.test(core)); assert.ok(/no-store/.test(core));
});
