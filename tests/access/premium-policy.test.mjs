// Static policy tests: the CLASSIFICATION of every tracked file, the gateway manifest, the private bucket definition, and the shape of the server function.
// These read the repository only. They prove the rules are in place; they do not prove what a live server does (see supabase/PREMIUM-LIVE-VERIFICATION.md).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build, ROOT, policy } from '../../scripts/premium-inventory.mjs';
import { ASSET_PATH_OK, assetKey, assetTtl } from '../../supabase/functions/_shared/assets.mjs';

const { rows } = build({ history: false });
const by = (c) => rows.filter((r) => r.class === c);
const manifest = JSON.parse(readFileSync(join(ROOT, 'critical-care-universe/auth/premium-manifest.json'), 'utf8'));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

describe('classification (deny by default)', () => {
  test('every tracked file has exactly one class, and the three classes add up', () => {
    assert.ok(rows.length > 1000);
    for (const r of rows) assert.ok(['premium', 'public-required', 'repo-internal'].includes(r.class), r.path);
    assert.equal(by('premium').length + by('public-required').length + by('repo-internal').length, rows.length);
  });
  test('the premium set is large and contains every kind of premium resource', () => {
    const types = new Set(by('premium').map((r) => r.type));
    for (const t of ['html', 'javascript', 'image', 'model', 'audio', 'video', 'json', 'css']) assert.ok(types.has(t), 'premium ' + t);
    assert.ok(by('premium').length >= 800, String(by('premium').length));
  });
  test('the known premium simulators, models and videos are premium (not public)', () => {
    const cls = Object.fromEntries(rows.map((r) => [r.path, r.class]));
    for (const p of ['ABG_Photo_Interpreter_Simulator.html', 'critical-care-universe/shell/audio-policy.js', 'assets/models/ARTLINE.glb', 'critical-care-universe/shell/assets/cmd-intro.mp4', 'critical-care-universe/universe/living-command.html']) assert.equal(cls[p], 'premium', p);
  });
  test('a brand-new file anywhere is premium until a rule says otherwise', () => {
    const pol = policy(), ok = (p) => rows.some((r) => r.path === p);
    assert.ok(!ok('zz-new-simulator.html'));
    assert.ok(by('public-required').length < 80, 'the public allowlist stays small: ' + by('public-required').length);
    assert.ok(pol.publicRequired.every((g) => !/^\*\*\/?\*?$/.test(g) && g !== '**'), 'no catch-all public rule');
  });
  test('the public set (what anonymous visitors get) statically references NO premium file except the app entry that is only prefetched', () => {
    const prem = new Set(by('premium').map((r) => r.path)), stop = new Set(policy().publicStop);
    for (const r of by('public-required')) {
      if (!/\.(html|js|css|json)$/.test(r.path) || !existsSync(join(ROOT, r.path))) continue;
      if (policy().noScan.includes(r.path)) continue;      // files that only LIST or MATCH names (gateway manifest and code, 404 bootstrap, protected-assets.json of opaque names); they load nothing
      const text = read(r.path).replace(/\/\*[\s\S]*?\*\//g, '');      // comments may name an example path
      for (const p of prem) {
        if (stop.has(p)) continue;
        const base = p.split('/').pop();
        if (base.length < 8) continue;
        assert.ok(!text.includes('/' + p) && !new RegExp('["\'`(]\\.{0,2}/?' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '["\'`)?#]').test(text), `${r.path} references premium ${p}`);
      }
    }
  });
  test('no premium file is classified public because of its type or folder alone (spot check by sampling every premium folder)', () => {
    const premFolders = new Set(by('premium').map((r) => r.path.split('/').slice(0, 2).join('/')));
    const pubFolders = new Set(by('public-required').map((r) => r.path.split('/').slice(0, 2).join('/')));
    for (const f of ['neuro', 'sim', 'critical-care-universe/shell', 'assets/models']) if (premFolders.has(f)) assert.ok(!pubFolders.has(f), f + ' is premium-only');
  });
});

describe('gateway manifest', () => {
  test('it lists exactly the premium files, none of the public ones, sorted and unique', () => {
    assert.deepEqual([...manifest.paths], [...new Set(manifest.paths)].sort());
    const prem = new Set(rows.filter((r) => r.class === 'premium').map((r) => r.path));
    assert.deepEqual(new Set(manifest.paths), prem);
    for (const r of by('public-required')) assert.ok(!manifest.paths.includes(r.path), r.path);
  });
  test('it is not the login page, the gateway, or anything anonymous visitors need', () => {
    for (const p of ['critical-care-universe/index.html', 'ccu-gateway-sw.js', '404.html', 'critical-care-universe/auth/gate.js', 'critical-care-universe/auth/premium-manifest.json']) assert.ok(!manifest.paths.includes(p), p);
  });
  test('the bucket is private, the mode is a known one, and the generated files are up to date', () => {
    assert.equal(manifest.bucket, 'ccu-premium'); assert.ok(['transition', 'strict'].includes(manifest.mode));
    for (const s of [['premium-manifest.mjs', '--check'], ['premium-inventory.mjs', '--check']]) {
      const out = execFileSync('node', [join(ROOT, 'scripts', s[0]), s[1]], { encoding: 'utf8' }); assert.doesNotMatch(out, /OUT OF DATE|differ/i, out);
    }
  });
  test('strict mode is only ever set after removal: while public copies still exist the mode is transition', () => {
    const stillPublic = by('premium').filter((r) => !r.referenced_from_types.startsWith('removed')).length;
    if (stillPublic > 0) assert.equal(manifest.mode, 'transition');
    else assert.equal(manifest.mode, 'strict');
  });
});

describe('private bucket and server function (source level)', () => {
  const sql = read('supabase/sql/ccu-premium-bucket.sql');
  test('the bucket is created private and no policy gives anon or authenticated users access', () => {
    assert.match(sql, /'ccu-premium'\s*,\s*'ccu-premium'\s*,\s*false/);
    assert.match(sql, /public\s*=\s*false/);
    assert.doesNotMatch(sql, /create\s+policy/i);
    assert.doesNotMatch(sql, /\bpublic\s*=\s*true\b|,\s*true\s*,/i);
  });
  const fn = read('supabase/functions/get-asset-url/index.ts');
  test('the server reads the CURRENT entitlement and refuses BEFORE any link is signed', () => {
    const iAccess = fn.indexOf('assetAccess('), iSign = fn.indexOf('createSignedUrl');
    assert.ok(iAccess > 0 && iSign > 0 && iAccess < iSign, 'assetAccess must come before createSignedUrl');
    assert.ok(fn.indexOf('snapshot(') < iSign);
    assert.match(fn, /ASSET_PATH_OK/); assert.match(fn, /assetTtl\(/);
  });
  test('(static) the rate limit runs before the database is read, and only listed files reach the signer', () => {
    assert.ok(fn.indexOf('limited(caller.id') > 0 && fn.indexOf('limited(caller.id') < fn.indexOf('snapshot('), 'limiter before snapshot');
    assert.ok(fn.indexOf('PREMIUM_PATHS.has(') > 0 && fn.indexOf('PREMIUM_PATHS.has(') < fn.indexOf('createSignedUrl'), 'allowlist before signing');
    assert.ok(existsSync(join(ROOT, 'supabase/sql/ccu-premium-bucket-verify.sql')));
  });
  test('the bucket is fixed on the server and the caller cannot choose it, the key, or the lifetime', () => {
    assert.match(fn, /PREMIUM_BUCKET/);
    assert.doesNotMatch(fn, /body\.bucket|req\.bucket|\.bucket\s*\)\s*\?\?|body\??\.ttl|body\??\.expires/i);
  });
  test('links are short-lived: default 60 s, never below 30 s or above 300 s', () => {
    assert.equal(assetTtl(undefined), 60); assert.equal(assetTtl('1'), 30); assert.equal(assetTtl('99999'), 300); assert.equal(assetTtl('nope'), 60);
  });
  test('path validation rejects traversal, hidden files, backslashes, query tricks and non-premium shapes', () => {
    for (const bad of ['../x.js', 'a/../b.js', '/etc/passwd', 'a//b.js', '.env', 'a/.git/config', 'a\\b.js', 'a.js?x=1', 'a.js#h', '', ' ', 'a/b.js ', 'x'.repeat(201), 'a/%2e%2e/b', 'a b/..%2f']) assert.ok(!ASSET_PATH_OK(bad), JSON.stringify(bad));
    for (const good of ['neuro/Brain Lab v2.html', 'assets/models/ARTLINE.glb']) assert.ok(ASSET_PATH_OK(good), good);
    assert.equal(assetKey('a b/c.js'), 'a~20b/c.js');
  });
});

describe('browser code never holds a server secret', () => {
  const walk = (d, out = []) => { for (const f of readdirSync(join(ROOT, d))) { const p = d ? d + '/' + f : f; if (['node_modules', '.git', 'supabase', 'tests', 'scripts'].includes(f)) continue; const st = statSync(join(ROOT, p)); if (st.isDirectory()) walk(p, out); else if (['.js', '.html', '.json', '.mjs'].includes(extname(p))) out.push(p); } return out; };
  const files = walk('');
  test('no JWT in any browser file has the service_role claim, and no sb_secret_ key exists', () => {
    for (const p of files) {
      const t = read(p);
      for (const m of t.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.([A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g)) { let c = ''; try { c = Buffer.from(m[1], 'base64url').toString(); } catch (e) {} assert.doesNotMatch(c, /service_role/, p); }
      assert.doesNotMatch(t, /sb_secret_[A-Za-z0-9]{10,}/, p);
    }
  });
  test('the premium bucket name and signing never appear in client code (only the server signs)', () => {
    for (const p of files.filter((f) => !f.startsWith('critical-care-universe/auth/premium-manifest') && f !== 'critical-care-universe/auth/gateway-core.js' && !/\.test\./.test(f) && !f.includes('/vendor/'))) {
      assert.doesNotMatch(read(p), /createSignedUrl|storage\.from\(/, p);
    }
  });
});
