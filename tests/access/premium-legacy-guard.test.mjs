// The retired raw-key uploader (scripts/migrate-assets.mjs, the "Migrate premium assets to private storage" workflow) must not be usable by accident for the premium migration.
// These tests fail if: the old command works again, the legacy copy runs without its explicit override, a workflow can touch the service-role key or storage uploads,
// a document tells people to run the old command, or any new file uploads to storage outside the reviewed tool. Offline: a local HTTP server proves no request is ever made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const walk = (d, out = []) => { for (const n of readdirSync(join(ROOT, d), { withFileTypes: true })) { if (n.name === 'node_modules' || n.name === '.git' || n.name === '__pycache__') continue; const p = d ? d + '/' + n.name : n.name; if (n.isDirectory()) walk(p, out); else out.push(p); } return out; };
const run = (args, env = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, timeout: 20000 });
const server = () => new Promise((resolve) => { const hits = []; const s = http.createServer((req, res) => { hits.push(req.method + ' ' + req.url); res.statusCode = 500; res.end('no'); }); s.listen(0, '127.0.0.1', () => resolve({ s, hits, url: 'http://127.0.0.1:' + s.address().port })); });
const OVERRIDE = 'CCU_LEGACY_RAW_KEY_UPLOAD', OVERRIDE_VALUE = 'I-UNDERSTAND-THIS-IGNORES-CANONICAL-KEYS';

test('the old command path is a stub: it exits with an error, says it is retired, and makes no request', async () => {
  const f = await server();
  try {
    const r = run(['scripts/migrate-assets.mjs', '--dir', 'critical-care-universe/universe/videos', '--ext', '.mp4', '--upload'], { SUPABASE_URL: f.url, SUPABASE_SERVICE_ROLE_KEY: 'test-not-a-key', [OVERRIDE]: OVERRIDE_VALUE });
    assert.notEqual(r.status, 0, 'the old command must not succeed, even with the legacy override set');
    assert.match(r.stderr, /RETIRED/);
    assert.match(r.stderr, /premium-migrate\.mjs/);
    assert.equal(f.hits.length, 0, 'no request may reach any server: ' + f.hits.join(', '));
    assert.ok(read('scripts/migrate-assets.mjs').split('\n').length < 12, 'the old path must stay a short stub, not regain the uploader');
  } finally { f.s.close(); }
});

test('the guarded legacy copy refuses to run without the explicit override, for upload, dry run and removal listing, and makes no request', async () => {
  const f = await server();
  try {
    for (const extra of [['--upload'], [], ['--print-removal']]) {
      const r = run(['scripts/legacy/migrate-assets.legacy.mjs', '--dir', 'critical-care-universe/universe/videos', '--ext', '.mp4', ...extra], { SUPABASE_URL: f.url, SUPABASE_SERVICE_ROLE_KEY: 'test-not-a-key' });
      assert.notEqual(r.status, 0, 'must refuse: ' + extra.join(' '));
      assert.match(r.stderr, /REFUSED/);
      assert.match(r.stderr, /premium-migrate\.mjs/);
      assert.doesNotMatch(r.stdout, /uploaded|would upload|git rm/);
    }
    for (const wrong of ['yes', '1', 'true', 'I-UNDERSTAND']) {
      const r = run(['scripts/legacy/migrate-assets.legacy.mjs', '--dir', 'x', '--upload'], { SUPABASE_URL: f.url, SUPABASE_SERVICE_ROLE_KEY: 'test-not-a-key', [OVERRIDE]: wrong });
      assert.notEqual(r.status, 0, 'a near-miss override value must not unlock it: ' + wrong);
    }
    assert.equal(f.hits.length, 0, 'no request may reach any server: ' + f.hits.join(', '));
  } finally { f.s.close(); }
});

test('with the exact override only the dry run is exercised here: it warns that keys are not canonical and still makes no request', async () => {
  const f = await server();
  try {
    const r = run(['scripts/legacy/migrate-assets.legacy.mjs', '--dir', 'critical-care-universe/universe/videos', '--ext', '.mp4'], { SUPABASE_URL: f.url, SUPABASE_SERVICE_ROLE_KEY: 'test-not-a-key', [OVERRIDE]: OVERRIDE_VALUE });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /WARNING.*canonical/i);
    assert.match(r.stdout, /Dry run/);
    assert.equal(f.hits.length, 0);
  } finally { f.s.close(); }
});

test('no GitHub workflow can use the service-role key, call a storage upload, or run any migration or removal tool', () => {
  const dir = '.github/workflows';
  const files = existsSync(join(ROOT, dir)) ? walk(dir) : [];
  const STAGING_UPLOAD = '.github/workflows/premium-upload-staging.yml';       // the ONE reviewed exception: staging project only, manual run, protected environment, never removes anything
  for (const f of files) {
    const t = read(f);
    if (f === STAGING_UPLOAD) continue;
    for (const bad of [/SERVICE_ROLE/i, /SUPABASE_SECRET/i, /migrate-assets/, /premium-migrate/, /premium-remove-public-copies/, /storage\/v1/, /x-upsert/i, /legacy/i]) assert.doesNotMatch(t, bad, `${f} must not match ${bad}`);
  }
  if (files.includes(STAGING_UPLOAD)) {
    const t = read(STAGING_UPLOAD);
    assert.match(t, /environment:\s*staging\b/);
    assert.match(t, /workflow_dispatch:/);
    assert.doesNotMatch(t, /^\s*(push|pull_request|pull_request_target|schedule|workflow_run):/m, 'manual runs only');
    assert.match(t, /STAGING_PROJECT_REF:\s*thxwbxibircmllyowvzl/);
    assert.match(t, /SUPABASE_URL:\s*https:\/\/thxwbxibircmllyowvzl\.supabase\.co/);
    assert.doesNotMatch(t, /ruuvtmdabnmutxxqgfkj/, 'never the production project');
    for (const bad of [/SUPABASE_SECRET/i, /premium-remove-public-copies/, /storage\/v1/, /x-upsert/i, /--apply/, /--confirm/, /migrate-assets/, /legacy/i, /PRODUCTION/i]) assert.doesNotMatch(t, bad, `${STAGING_UPLOAD} must not match ${bad}`);
    assert.deepEqual([...t.matchAll(/premium-migrate\.mjs (--[a-z]+)/g)].map((m) => m[1]).filter((x, i, a) => a.indexOf(x) === i).sort(), ['--plan', '--upload', '--verify'], 'only plan, upload and verify');
    assert.deepEqual([...t.matchAll(/premium-migrate\.mjs --upload (--[a-z-]+)/g)].map((m) => m[1]).filter((x, i, a) => a.indexOf(x) === i).sort(), ['--project-ref', '--replace-changed'], 'upload takes only the staging project and the staging-only replace flag');
    assert.deepEqual([...t.matchAll(/\w*SERVICE_ROLE\w*/gi)].map((m) => m[0]).filter((x, i, a) => a.indexOf(x) === i).sort(), ['STAGING_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_ROLE_KEY'], 'only the staging key');
  }
  // the old workflow is kept for history, but outside the only folder GitHub executes
  assert.ok(existsSync(join(ROOT, '.github/legacy-disabled/migrate-premium-assets.yml.disabled')), 'the original workflow is preserved');
  assert.ok(!existsSync(join(ROOT, '.github/workflows/migrate-premium-assets.yml')), 'the legacy workflow must not be back in .github/workflows');
  assert.match(read('.github/legacy-disabled/migrate-premium-assets.yml.disabled'), /DISABLED LEGACY WORKFLOW/);
});

test('nothing outside the reviewed tool uploads to storage: only the allowed files may contain a storage write', () => {
  const ALLOWED = new Set(['scripts/premium-migrate.mjs', 'scripts/legacy/migrate-assets.legacy.mjs', 'tests/sandbox/premium-live-check.mjs', 'tests/runtime/bundle-exec.test.mjs', 'tests/access/premium-migration.test.mjs', 'tests/access/premium-legacy-guard.test.mjs', 'tests/access/premium-hardening.test.mjs', 'tests/security/mutation-runner.mjs']);
  const hits = [];
  for (const root of ['scripts', '.github', 'tests', 'supabase/functions', 'critical-care-universe']) {
    for (const f of walk(root)) {
      if (!/\.(mjs|js|ts|yml|yaml|sh|py|disabled)$/.test(f) || f.includes('/vendor/')) continue;
      if (statSync(join(ROOT, f)).size > 2_000_000) continue;
      const t = read(f);
      if (/storage\/v1\/object|x-upsert/i.test(t) && !ALLOWED.has(f)) hits.push(f);
    }
  }
  assert.deepEqual(hits, [], 'a new file writes to storage without review: add it to the review package or use scripts/premium-migrate.mjs');
});

test('no document tells anyone to run the retired command, and the migration docs point at the reviewed tool', () => {
  const bad = [];
  for (const f of walk('supabase').concat(walk('.github'), ['README.md'].filter((x) => existsSync(join(ROOT, x))))) {
    if (!/\.(md|txt)$/.test(f)) continue;
    const t = read(f);
    if (/node\s+scripts\/migrate-assets/.test(t) || /node\s+scripts\/legacy\/migrate-assets/.test(t)) bad.push(f);
  }
  assert.deepEqual(bad, [], 'documents must not instruct running the retired uploader');
  assert.match(read('supabase/README-access.md'), /premium-migrate\.mjs/);
  assert.match(read('supabase/PREMIUM-MIGRATION-PLAN.md'), /premium-migrate\.mjs/);
});

test('the reviewed tool still has its safety properties (so the guard is not protecting a weaker replacement)', () => {
  const t = read('scripts/premium-migrate.mjs');
  assert.match(t, /--project-ref/);
  assert.match(t, /assetKey/);
  assert.match(t, /'x-upsert': 'false'/);
  assert.match(t, /--replace-changed is only allowed for the staging project/, 'replacing is refused for any other project');
  assert.match(t, /sha256/i);
  assert.match(t, /bytesOf/);
});
