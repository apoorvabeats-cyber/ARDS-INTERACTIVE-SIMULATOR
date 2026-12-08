// Self-audit hardening tests (implementation-team self-audit, NOT an independent review): canonical storage keys, the server-side premium list, the rate limiter,
// address normalization in the gateway, and the invariants the revocation-window analysis relies on. Pure and offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { assetKey, assetPathOf, ASSET_PATH_OK, assetTtl } from '../../supabase/functions/_shared/assets.mjs';
import { createLimiter, createAssetLimiter, ASSET_LIMITS } from '../../supabase/functions/_shared/ratelimit.mjs';
import { PREMIUM_PATHS } from '../../supabase/functions/_shared/premium-paths.mjs';
const require = createRequire(import.meta.url);
const G = require('../../critical-care-universe/auth/gateway-core.js');
const manifest = JSON.parse(readFileSync(new URL('../../critical-care-universe/auth/premium-manifest.json', import.meta.url), 'utf8'));
const protectedAssets = JSON.parse(readFileSync(new URL('../../critical-care-universe/auth/protected-assets.json', import.meta.url), 'utf8'));

test('canonical keys: every premium path maps to a lower-case key that decodes back exactly, and no two keys are equal even when case is ignored', () => {
  const folded = new Map();
  for (const p of manifest.paths) {
    const k = assetKey(p);
    assert.equal(k, k.toLowerCase(), 'no upper-case letter in a key: ' + p); assert.equal(assetPathOf(k), p, 'round trip: ' + p); assert.ok(/^[a-z0-9/_.!-]+$/.test(k), k);
    assert.ok(!folded.has(k), `key shared by ${p} and ${folded.get(k)}`); folded.set(k, p);
  }
  assert.equal(folded.size, manifest.paths.length);
});
test('the V2/v2 and V3/v3 pairs are exactly the case-colliding paths, and each pair gets two different keys', () => {
  const by = new Map(); for (const p of manifest.paths) by.set(p.toLowerCase(), (by.get(p.toLowerCase()) || []).concat(p));
  const groups = [...by.values()].filter((g) => g.length > 1).map((g) => g.sort());
  assert.deepEqual(groups, [['Cardiac_Rhythm_Decision_Simulator_V2.html', 'Cardiac_Rhythm_Decision_Simulator_v2.html'], ['Cardiac_Rhythm_Decision_Simulator_V3.html', 'Cardiac_Rhythm_Decision_Simulator_v3.html']]);
  for (const g of groups) assert.notEqual(assetKey(g[0]).toLowerCase(), assetKey(g[1]).toLowerCase());
});
test('the key rule is injective on random allowed strings (so no two different paths can ever share a key), and refuses non-ASCII instead of guessing', () => {
  const alpha = 'abcXYZ019 /_.-', seen = new Map(); let r = 12345; const rnd = () => (r = (r * 1103515245 + 12345) & 0x7fffffff);
  for (let i = 0; i < 20000; i++) { let s = ''; const n = 1 + (rnd() % 12); for (let j = 0; j < n; j++) s += alpha[rnd() % alpha.length]; const k = assetKey(s); assert.equal(assetPathOf(k), s); if (seen.has(k)) assert.equal(seen.get(k), s); seen.set(k, s); }
  for (const bad of ['é', 'é', 'á', '．', 'a~b']) { if (bad === 'a~b') { assert.equal(assetKey(bad), 'a!7eb'); assert.equal(assetPathOf('a!7eb'), 'a~b'); } else assert.throws(() => assetKey(bad), RangeError); }
});
test('the 15 videos served by the earlier protected-asset mechanism keep their storage keys', () => {
  assert.ok(protectedAssets.protected.length === 15);
  for (const e of protectedAssets.protected) { const p = typeof e === 'string' ? e : e.path; assert.ok(PREMIUM_PATHS.has(p), p + ' is premium'); assert.equal(assetKey(p), p, p + ' key unchanged'); }
});
test('the server-side premium list equals the gateway manifest (no drift), contains only signable paths, and the generated key mapping is current', () => {
  assert.deepEqual([...PREMIUM_PATHS].sort(), [...manifest.paths].sort());
  for (const p of PREMIUM_PATHS) assert.ok(ASSET_PATH_OK(p), p);
  assert.match(execFileSync('node', ['scripts/premium-keys.mjs', '--check'], { encoding: 'utf8' }), /up to date/);
  assert.match(execFileSync('node', ['scripts/premium-manifest.mjs', '--check'], { encoding: 'utf8' }), /up to date/);
});
test('path validation: traversal, encoded and double-encoded separators, Unicode forms, control characters, case variants and whitespace tricks', () => {
  const bad = ['../x', 'a/../b', '/a', 'a//b', 'a/./b', 'a\\b', '%2e%2e/x', 'a/%2e%2e/b', 'a%2fb', 'a%252fb', 'a%00b', 'café', 'café', 'a／b', 'a．．/b', 'a​b', 'a‮b', 'a b', 'a\tb', 'a\nb', 'a\rb', 'a\u0000b', 'a ', ' a', 'a/ ', '.hidden', 'a/.hidden', 'a/b/', '', 'a'.repeat(201), 'İ.html', 'a?b', 'a#b', 'a;b', 'a:b', 'a*b', 'a|b', 'a"b', "a'b", 'a<b', 'a~b', 'aK.html'];
  for (const b of bad) assert.ok(!ASSET_PATH_OK(b), JSON.stringify(b));
  for (const nonString of [null, undefined, 5, {}, [], ['a'], true]) assert.ok(!ASSET_PATH_OK(nonString));
  assert.ok(ASSET_PATH_OK('neuro/Brain Lab v2.html'));
});
test('case: a path that differs from a premium path only in letter case is NOT on the premium list (it is a different, unknown file)', () => {
  let n = 0; for (const p of manifest.paths) { const v = p.toLowerCase() === p ? p.toUpperCase() : p.toLowerCase(); if (!PREMIUM_PATHS.has(v)) n++; }
  assert.ok(n >= manifest.paths.length - 4, 'only the case-colliding pairs map onto each other: ' + n);
});
test('TTL is always inside 30..300 s and never NaN, for any input', () => {
  for (const v of [undefined, null, '', 'x', NaN, Infinity, -Infinity, -5, 0, 1, 29, 30, 59.6, 60, 301, 1e9, '1e9', '0x10', {}, []]) { const t = assetTtl(v); assert.ok(Number.isInteger(t) && t >= 30 && t <= 300, String(v) + ' -> ' + t); }
});

// ------------------------------------------------------------------ rate limiter
test('limiter: counts per key inside a window, refuses with a sensible Retry-After, does not count refused calls, and resets after the window', () => {
  let t = 0; const L = createLimiter({ windowMs: 60000, max: 3, now: () => t });
  assert.ok(L.hit('a').ok && L.hit('a').ok && L.hit('a').ok); const no = L.hit('a'); assert.ok(!no.ok); assert.equal(no.retryAfterSec, 60);
  t = 59000; assert.equal(L.hit('a').retryAfterSec, 1); assert.ok(L.hit('b').ok, 'another key is independent');
  t = 60000; assert.ok(L.hit('a').ok, 'a new window starts'); assert.ok(L.hit('a', 2).ok); assert.ok(!L.hit('a').ok);
  assert.ok(!L.hit('c', 4).ok, 'one call that costs more than the limit is refused'); assert.ok(L.hit('c', 3).ok, 'a refused call was not counted');
});
test('limiter: memory is bounded however many accounts call', () => {
  let t = 0; const L = createLimiter({ windowMs: 60000, max: 1, maxKeys: 100, now: () => t });
  for (let i = 0; i < 10000; i++) L.hit('u' + i); assert.ok(L.size() <= 100, String(L.size())); t = 120000; L.hit('z'); assert.ok(L.size() <= 100);
});
test('asset limiter: 60 calls a minute and 1500 paths per 5 minutes per account; a normal page load is nowhere near it', () => {
  let t = 0; const A = createAssetLimiter(() => t); let ok = 0; while (A('u1', 1).ok) ok++; assert.equal(ok, ASSET_LIMITS.callsPerMinute);
  assert.ok(A('u2', 20).ok, 'another account is untouched');
  t = 1000; const B = createAssetLimiter(() => t); for (let i = 0; i < 8; i++) assert.ok(B('page', 20).ok, 'a 150-file page load = 8 calls');
  t = 0; const C = createAssetLimiter(() => t); let paths = 0; for (let m = 0; m < 5; m++) { t = m * 60000; for (let i = 0; i < 50; i++) { if (C('s', 20).ok) paths += 20; } } assert.ok(paths <= ASSET_LIMITS.pathsPer5Minutes, 'paths per 5 minutes capped at ' + paths);
});

// ------------------------------------------------------------------ gateway address handling
test('gateway normalize/resolve: encoded separators, double encoding, backslashes, dot segments, Unicode and case never reach a premium file they do not name', () => {
  const SET = new Set(['neuro/Brain Lab v2.html', 'sim/a.js', 'Cardiac_V2.html', 'Cardiac_v2.html', 'neuro/index.html']);
  const nul = ['/sim/%2e%2e/sim/a.js', '/sim/%2E%2E/sim/a.js', '/sim%2fa.js', '/sim/%252e%252e/a.js', '/sim\\a.js', '/sim/a.js%00', '/sim//a.js', '/sim/./a.js', '/sim/../sim/a.js', '/SIM/A.JS', '/sim/A.js', '/sim/a.js/', '/sim/a.JS', '/sim/a‮.js', '/sim/ａ.js', '/neuro/Brain%20Lab%20v2.html%20', '/Cardiac_V2.html%0a', '/neuro/Brain+Lab+v2.html'];
  for (const p of nul) assert.equal(G.resolve(p, SET), null, p);
  assert.equal(G.resolve('/neuro/Brain%20Lab%20v2.html', SET), 'neuro/Brain Lab v2.html'); assert.equal(G.resolve('/Cardiac_V2.html', SET), 'Cardiac_V2.html'); assert.equal(G.resolve('/Cardiac_v2.html', SET), 'Cardiac_v2.html');
});
test('invariant behind the revocation analysis: the gateway never keeps a link longer than half of its life, and never more than 30 s', async () => {
  for (const [expires, want] of [[30, 15000], [60, 30000], [300, 30000], [10, 5000], [0, 30000]]) {
    let t = 1e6, nLinks = 0; const fetchFn = async (u) => { if (String(u).endsWith('/get-asset-url')) { nLinks++; return new Response(JSON.stringify({ ok: true, expiresInSeconds: expires || undefined, urls: { 'sim/a.js': 'https://s.example/x?n=' + nLinks } }), { status: 200 }); } return new Response('x', { status: 200 }); };
    const g = G.create({ fetch: fetchFn, now: () => t, getCredentials: async () => ({ token: 'T', functionsUrl: 'https://p.example/functions/v1' }), loginUrl: '/l', mode: 'strict' });
    const mk = () => new Request('https://site.example/sim/a.js'), set = new Set(['sim/a.js']);
    await g.handle(mk(), set, '/'); await g.handle(mk(), set, '/'); assert.equal(nLinks, 1, 'reused inside the window');
    t += want - 1; await g.handle(mk(), set, '/'); assert.equal(nLinks, 1, expires + ' still cached just before ' + want);
    t += 2; await g.handle(mk(), set, '/'); assert.equal(nLinks, 2, expires + ' asked again after ' + want + ' ms');
  }
});
test('gateway: rate-limit and other server errors never fall back to a public copy, in strict OR transition mode', async () => {
  for (const mode of ['strict', 'transition']) for (const status of [429, 500, 502, 503]) {
    let storage = 0; const g = G.create({ fetch: async (u) => { if (String(u).endsWith('/get-asset-url')) return new Response(JSON.stringify({ error: 'x' }), { status }); storage++; return new Response('x'); }, now: () => 1e6, getCredentials: async () => ({ token: 'T', functionsUrl: 'https://p.example/functions/v1' }), loginUrl: '/l', mode });
    const r = await g.handle(new Request('https://site.example/sim/a.js'), new Set(['sim/a.js']), '/');
    assert.ok(r !== null, mode + ' ' + status + ': must answer itself, not pass the request on to the network'); assert.equal(r.status, 503); assert.equal(storage, 0);
  }
});
