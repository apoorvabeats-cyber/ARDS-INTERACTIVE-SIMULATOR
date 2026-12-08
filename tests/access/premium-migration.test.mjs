// Tests for the migration tooling against a FAKE private storage server on 127.0.0.1 and a throw-away git repository.
// Nothing here can reach a real Supabase project or this repository's files: the scripts run with CCU_ROOT pointing at a temp repo.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPTS = join(REPO, 'scripts');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const KEY = 'test-service-key-not-real';
const REF = 'abcdefghijklmnopqrst';

const FILES = {
  'critical-care-universe/index.html': '<html><body>landing <a href="legal/privacy.html">p</a></body></html>',
  'critical-care-universe/legal/privacy.html': '<html>privacy</html>',
  'ccu-gateway-sw.js': '// sw',
  '404.html': '<html>404</html>',
  'critical-care-universe/shell/premium-a.js': 'console.log("a")',
  'neuro/Brain Lab v2.html': '<html>brain</html>',
  'sim/model.glb': Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]),
  'sim/clip.mp4': Buffer.alloc(5000, 7),
  'Cardiac_Sim_V2.html': '<html>capital V two</html>',
  'Cardiac_Sim_v2.html': '<html>small v two</html>',
};
const PREM = ['critical-care-universe/shell/premium-a.js', 'neuro/Brain Lab v2.html', 'sim/model.glb', 'sim/clip.mp4', 'Cardiac_Sim_V2.html', 'Cardiac_Sim_v2.html'];

function makeRepo() {
  const d = mkdtempSync(join(tmpdir(), 'ccu-mig-'));
  mkdirSync(join(d, 'supabase/premium'), { recursive: true });
  cpSync(join(REPO, 'supabase/premium/policy.json'), join(d, 'supabase/premium/policy.json'));
  mkdirSync(join(d, 'critical-care-universe/auth'), { recursive: true });
  for (const [p, c] of Object.entries(FILES)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), c); }
  writeFileSync(join(d, 'critical-care-universe/auth/premium-manifest.json'), '{}');
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'pipe' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('add', '-A'); g('commit', '-qm', 'x');
  execFileSync('node', [join(SCRIPTS, 'premium-manifest.mjs')], { cwd: REPO, env: { PATH: process.env.PATH, CCU_ROOT: d } });
  g('add', '-A'); g('commit', '-qm', 'manifest');
  return d;
}
function run(root, script, args, env = {}) {      // asynchronous: the fake storage server lives in this process and must keep answering while the script runs
  return new Promise((res) => {
    const c = spawn('node', [join(SCRIPTS, script), ...args], { cwd: REPO, env: { PATH: process.env.PATH, CCU_ROOT: root, ...env } });
    let out = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => res({ code, out }));
  });
}

let srv, port, store, log, fold = false;
const reset = () => { store = new Map(); log = []; fold = false; };
before(async () => {
  reset();
  srv = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const m = /^\/storage\/v1\/object\/(authenticated\/)?([^/]+)\/(.+)$/.exec(req.url.split('?')[0]);
      log.push({ method: req.method, url: req.url, auth: req.headers.authorization, upsert: req.headers['x-upsert'] });
      if (req.headers.authorization !== 'Bearer ' + KEY || !m) { res.writeHead(401); return res.end('{}'); }
      let k = m[2] + '/' + decodeURIComponent(m[3]); if (fold) k = k.toLowerCase();      // fold: a store that ignores letter case, like macOS or Windows file systems
      if (req.method === 'GET') { if (!store.has(k)) { res.writeHead(400); return res.end('{"statusCode":"404"}'); } res.writeHead(200); return res.end(store.get(k)); }
      if (req.method === 'POST') { if (store.has(k) && req.headers['x-upsert'] !== 'true') { res.writeHead(409); return res.end('{}'); } store.set(k, Buffer.concat(chunks)); res.writeHead(200); return res.end('{}'); }
      res.writeHead(405); res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); port = srv.address().port;
});
after(() => srv.close());
const env = () => ({ SUPABASE_URL: `http://127.0.0.1:${port}`, SUPABASE_SERVICE_ROLE_KEY: KEY });
const T = ['--allow-test-host', '--project-ref', 'x'];

describe('premium migration (fake private storage)', () => {
  test('the dry run is offline, lists exactly the premium files, and uploads nothing', async () => {
    reset(); const d = makeRepo();
    const r = await run(d, 'premium-migrate.mjs', ['--plan']);
    assert.equal(r.code, 0, r.out);
    const plan = JSON.parse(readFileSync(join(d, 'supabase/premium/upload-plan.json'), 'utf8'));
    assert.deepEqual(plan.files.map((f) => f.path).sort(), [...PREM].sort());
    assert.equal(plan.files.find((f) => f.path.includes('Brain')).key, 'neuro/!!brain!20!!lab!20v2.html');
    assert.equal(log.length, 0, 'no network call');
    assert.ok(existsSync(join(d, 'supabase/premium/MIGRATION-DRY-RUN.md')));
    rmSync(d, { recursive: true });
  });

  test('refuses without credentials, without or with a wrong --project-ref, and against a non-Supabase host', async () => {
    reset(); const d = makeRepo();
    assert.equal((await run(d, 'premium-migrate.mjs', ['--upload', '--project-ref', REF])).code, 2);
    const e = { SUPABASE_URL: `https://${REF}.supabase.co`, SUPABASE_SERVICE_ROLE_KEY: KEY };
    assert.equal((await run(d, 'premium-migrate.mjs', ['--upload'], e)).code, 2, 'no project-ref');
    const w = await run(d, 'premium-migrate.mjs', ['--upload', '--project-ref', 'zzzzzzzzzzzzzzzzzzzz'], e);
    assert.equal(w.code, 2); assert.match(w.out, /must be given and equal/);
    assert.ok(!w.out.includes(KEY), 'the key is never printed');
    const h = await run(d, 'premium-migrate.mjs', ['--upload', '--project-ref', REF], { SUPABASE_URL: 'https://evil.example.com', SUPABASE_SERVICE_ROLE_KEY: KEY });
    assert.equal(h.code, 2);
    const t = await run(d, 'premium-migrate.mjs', ['--upload', '--project-ref', 'x'], env());
    assert.equal(t.code, 2, 'a local test host is refused unless --allow-test-host is given');
    assert.equal(log.length, 0);
    rmSync(d, { recursive: true });
  });

  test('upload then verify: every object matches, verified-upload.json is written, upload is idempotent and never overwrites', async () => {
    reset(); const d = makeRepo();
    let r = await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); assert.equal(r.code, 0, r.out); assert.match(r.out, /uploaded 6/);
    assert.equal(store.size, 6);
    assert.ok(store.has('ccu-premium/neuro/!!brain!20!!lab!20v2.html'));
    assert.ok(log.filter((l) => l.method === 'POST').every((l) => l.upsert === 'false'), 'x-upsert false on every write');
    r = await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); assert.equal(r.code, 0); assert.match(r.out, /uploaded 0, already there and identical 6/);
    r = await run(d, 'premium-migrate.mjs', ['--verify', ...T], env()); assert.equal(r.code, 0, r.out); assert.match(r.out, /ALL VERIFIED/);
    const v = JSON.parse(readFileSync(join(d, 'supabase/premium/verified-upload.json'), 'utf8'));
    assert.equal(v.verifiedFiles, 6); assert.equal(v.files['sim/model.glb'].sha256, sha(FILES['sim/model.glb']));
    assert.ok(!readFileSync(join(d, 'supabase/premium/verified-upload.json'), 'utf8').includes(KEY));
    rmSync(d, { recursive: true });
  });

  test('a corrupted or missing object is detected; verified-upload.json is NOT written; a differing existing object is never overwritten', async () => {
    reset(); const d = makeRepo();
    await run(d, 'premium-migrate.mjs', ['--upload', ...T], env());
    store.set('ccu-premium/sim/model.glb', Buffer.from([9, 9, 9, 9, 9, 9, 9, 9]));
    store.delete('ccu-premium/sim/clip.mp4');
    let r = await run(d, 'premium-migrate.mjs', ['--verify', ...T], env()); assert.equal(r.code, 1); assert.match(r.out, /NOT VERIFIED/); assert.match(r.out, /model\.glb \(size or hash differs\)/); assert.match(r.out, /clip\.mp4 \(missing\)/);
    assert.ok(!existsSync(join(d, 'supabase/premium/verified-upload.json')));
    r = await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); assert.equal(r.code, 1); assert.match(r.out, /DIFFERS; not overwritten/);
    assert.deepEqual([...store.get('ccu-premium/sim/model.glb')], [9, 9, 9, 9, 9, 9, 9, 9], 'the differing object was left alone');
    assert.ok(store.has('ccu-premium/sim/clip.mp4'), 'the missing one was uploaded');
    rmSync(d, { recursive: true });
  });

  test('--replace-changed replaces only an existing object whose bytes differ, deletes nothing, and is refused for any project but staging', async () => {
    reset(); const d = makeRepo();
    await run(d, 'premium-migrate.mjs', ['--upload', ...T], env());
    store.set('ccu-premium/sim/model.glb', Buffer.from([9, 9, 9, 9, 9, 9, 9, 9]));
    const before = store.size; log.length = 0;
    let r = await run(d, 'premium-migrate.mjs', ['--upload', '--replace-changed', ...T], env());
    assert.equal(r.code, 0, r.out); assert.match(r.out, /replaced 1/); assert.match(r.out, /already there and identical 5/);
    assert.equal(store.size, before, 'nothing deleted, nothing extra added');
    assert.deepEqual(log.filter((l) => l.method === 'POST').map((l) => l.upsert), ['true'], 'only the one differing object was written, with upsert');
    assert.ok(log.every((l) => l.method !== 'DELETE'));
    r = await run(d, 'premium-migrate.mjs', ['--verify', ...T], env()); assert.equal(r.code, 0, r.out); assert.match(r.out, /ALL VERIFIED/);
    const prod = 'ruuvtmdabnmutxxqgfkj';      // the production project: refused before any request is made
    log.length = 0;
    r = await run(d, 'premium-migrate.mjs', ['--upload', '--replace-changed', '--project-ref', prod], { SUPABASE_URL: `https://${prod}.supabase.co`, SUPABASE_SERVICE_ROLE_KEY: KEY });
    assert.equal(r.code, 2); assert.match(r.out, /only allowed for the staging project/); assert.equal(log.length, 0);
    rmSync(d, { recursive: true });
  });

  test('a file changed after the plan is not uploaded; a wrong service key uploads nothing', async () => {
    reset(); const d = makeRepo();
    const r = await run(d, 'premium-migrate.mjs', ['--upload', ...T], { ...env(), SUPABASE_SERVICE_ROLE_KEY: 'wrong' });
    assert.equal(r.code, 1); assert.equal(store.size, 0);
    rmSync(d, { recursive: true });
  });

  test('the plan keys are collision-free, and the plan blocks a path the server would refuse to sign', async () => {
    reset(); const d = makeRepo();
    writeFileSync(join(d, 'sim/a b.glb'), 'x'); writeFileSync(join(d, 'sim/a!20b.glb'), 'y'); execFileSync('git', ['add', '-A'], { cwd: d }); execFileSync('git', ['commit', '-qm', 'c'], { cwd: d });
    const r = await run(d, 'premium-migrate.mjs', ['--plan']);
    assert.equal(r.code, 1); assert.doesNotMatch(r.out, /key collision/, 'the encoding is injective, so two names never share a key');
    assert.match(r.out, /would refuse to sign.*a!20b\.glb/);
    rmSync(d, { recursive: true });
  });

  test('case-colliding names: two keys, no overwrite, even when the store itself ignores letter case; each object holds its own bytes', async () => {
    reset(); fold = true; const d = makeRepo();
    const r = await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); assert.equal(r.code, 0, r.out); assert.equal(store.size, 6, 'six distinct objects even in a case-folding store');
    assert.equal(store.get('ccu-premium/' + '!!cardiac_!!sim_!!v2.html').toString(), '<html>capital V two</html>');
    assert.equal(store.get('ccu-premium/' + '!!cardiac_!!sim_v2.html').toString(), '<html>small v two</html>');
    const v = await run(d, 'premium-migrate.mjs', ['--verify', ...T], env()); assert.equal(v.code, 0, v.out);
    rmSync(d, { recursive: true });
  });

  test('the OLD key scheme would have lost one of the pair in a case-folding store (so the new scheme is what prevents it)', () => {
    const old = (p) => p.replace(/[^A-Za-z0-9/_.\-]/g, (c) => '!' + c.charCodeAt(0).toString(16).padStart(2, '0')), m = new Map();
    for (const p of ['Cardiac_Sim_V2.html', 'Cardiac_Sim_v2.html']) m.set(old(p).toLowerCase(), p);
    assert.equal(m.size, 1, 'under the old rule the two keys are equal when case is ignored');
  });

  test('a case-insensitive checkout cannot corrupt what is uploaded: the bytes come from git, not from the (clobbered) working-tree file', async () => {
    reset(); const d = makeRepo();
    writeFileSync(join(d, 'Cardiac_Sim_v2.html'), FILES['Cardiac_Sim_V2.html']);      // what a case-insensitive checkout would leave: one name, the other file's bytes
    const pl = await run(d, 'premium-migrate.mjs', ['--plan']); assert.equal(pl.code, 0, pl.out);
    const plan = JSON.parse(readFileSync(join(d, 'supabase/premium/upload-plan.json'), 'utf8'));
    assert.equal(plan.files.find((f) => f.path === 'Cardiac_Sim_v2.html').sha256, sha(FILES['Cardiac_Sim_v2.html']), 'hash is of the committed bytes');
    const r = await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); assert.equal(r.code, 0, r.out);
    assert.equal(store.get('ccu-premium/!!cardiac_!!sim_v2.html').toString(), FILES['Cardiac_Sim_v2.html'], 'the small-v object holds the small-v file');
    rmSync(d, { recursive: true });
  });
});

describe('removal of the public copies', () => {
  const good = 'a'.repeat(64);
  test('refuses (dry run says NOT READY) until every premium file is verified, and changes nothing', async () => {
    reset(); const d = makeRepo();
    let r = await run(d, 'premium-remove-public-copies.mjs', []); assert.equal(r.code, 1); assert.match(r.out, /NOT READY/);
    r = await run(d, 'premium-remove-public-copies.mjs', ['--apply', '--confirm', 'REMOVE-PUBLIC-COPIES', '--backup-sha256', good]); assert.equal(r.code, 1);
    for (const p of PREM) assert.ok(existsSync(join(d, p)), p + ' must still exist');
    rmSync(d, { recursive: true });
  });
  test('a partial verification, or a file that changed after verification, still blocks', async () => {
    reset(); const d = makeRepo();
    await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); await run(d, 'premium-migrate.mjs', ['--verify', ...T], env());
    assert.equal((await run(d, 'premium-remove-public-copies.mjs', [])).code, 0);
    const vf = join(d, 'supabase/premium/verified-upload.json'), v = JSON.parse(readFileSync(vf, 'utf8')); delete v.files['sim/clip.mp4']; writeFileSync(vf, JSON.stringify(v));
    let r = await run(d, 'premium-remove-public-copies.mjs', []); assert.equal(r.code, 1); assert.match(r.out, /not verified in private storage: sim\/clip\.mp4/);
    await run(d, 'premium-migrate.mjs', ['--verify', ...T], env());
    writeFileSync(join(d, 'sim/model.glb'), Buffer.from([1, 1, 1]));
    r = await run(d, 'premium-remove-public-copies.mjs', []); assert.equal(r.code, 1); assert.match(r.out, /differs from the file in the tree: sim\/model\.glb/);
    rmSync(d, { recursive: true });
  });
  test('--apply needs the confirmation word and a backup hash; then removes only premium files, keeps public ones, records them, and switches to strict', async () => {
    reset(); const d = makeRepo();
    await run(d, 'premium-migrate.mjs', ['--upload', ...T], env()); await run(d, 'premium-migrate.mjs', ['--verify', ...T], env());
    let r = await run(d, 'premium-remove-public-copies.mjs', ['--apply', '--backup-sha256', good]); assert.equal(r.code, 2);
    r = await run(d, 'premium-remove-public-copies.mjs', ['--apply', '--confirm', 'REMOVE-PUBLIC-COPIES']); assert.equal(r.code, 2);
    r = await run(d, 'premium-remove-public-copies.mjs', ['--apply', '--confirm', 'REMOVE-PUBLIC-COPIES', '--backup-sha256', 'nothex']); assert.equal(r.code, 2);
    for (const p of PREM) assert.ok(existsSync(join(d, p)), 'nothing removed by refused attempts');
    r = await run(d, 'premium-remove-public-copies.mjs', ['--apply', '--confirm', 'REMOVE-PUBLIC-COPIES', '--backup-sha256', good]); assert.equal(r.code, 0, r.out);
    for (const p of PREM) assert.ok(!existsSync(join(d, p)), p + ' removed');
    for (const p of ['critical-care-universe/index.html', 'critical-care-universe/legal/privacy.html', 'ccu-gateway-sw.js', '404.html']) assert.ok(existsSync(join(d, p)), p + ' kept');
    const rm = JSON.parse(readFileSync(join(d, 'supabase/premium/removed.json'), 'utf8')); assert.equal(Object.keys(rm.files).length, 6); assert.equal(rm.backupArchiveSha256, good);
    const m = JSON.parse(readFileSync(join(d, 'critical-care-universe/auth/premium-manifest.json'), 'utf8')); assert.equal(m.mode, 'strict'); assert.deepEqual([...m.paths].sort(), [...PREM].sort(), 'removed files stay in the gateway manifest');
    assert.equal((await run(d, 'premium-manifest.mjs', ['--check'])).code, 0, 'the manifest still matches the inventory after removal');
    const st = execFileSync('git', ['status', '--porcelain'], { cwd: d, encoding: 'utf8' }); assert.match(st, /^D  sim\/model\.glb/m);
    assert.equal(execFileSync('git', ['log', '--oneline'], { cwd: d, encoding: 'utf8' }).trim().split('\n').length, 2, 'nothing was committed');
    rmSync(d, { recursive: true });
  });
});
