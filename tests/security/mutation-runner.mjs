// Mutation testing of the premium-content security checks. For each deliberately introduced defect it (1) edits ONE source file, (2) rebuilds the Edge Function bundles when needed,
// (3) runs the tests that are supposed to notice, and (4) requires them to FAIL. A defect that no test notices is a "survivor" and a gap in the tests.
// Every mutation is reverted with `git checkout` afterwards and the run refuses to start (or finish quietly) unless the working tree is clean, so it cannot leave a weakened file behind.
//   node tests/security/mutation-runner.mjs [--only M1,M3] [--out supabase/PREMIUM-MUTATION-RESULTS.md]
// Needs the same tools as the regression suite (Deno, PostgreSQL via tests/db, Playwright). Offline. Uses nothing live.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const only = (arg('--only', '') || '').split(',').filter(Boolean);
const sh = (cmd, o = {}) => spawnSync('bash', ['-lc', cmd], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 540000, ...o });
const dirty = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' }).trim();

const CMD = {
  A: { name: 'get-asset-url under real Deno + PostgreSQL (bundle-exec, Deno 2.9.6)', rebuild: true, run: `chmod -R a+rX . ; cd tests/runtime && DENO_CACHE_ROOT=/tmp/denodirs DENOS=2.9.6=/tmp/denotry/node_modules/.bin/deno runuser -u pguser -- node --test --test-force-exit --test-name-pattern=get-asset-url bundle-exec.test.mjs` },
  B: { name: 'node tests: gateway core, hardening, policy', run: 'node --test tests/access/gateway-core.test.mjs tests/access/premium-hardening.test.mjs tests/access/premium-policy.test.mjs' },
  C: { name: 'real Chromium + real service worker (gateway-browser.py, scenarios g01-g09)', run: 'python3 tests/access/gateway-browser.py g0' },
  E: { name: 'legacy migration guard (retired uploader cannot run by accident)', run: 'node --test tests/access/premium-legacy-guard.test.mjs' },
  D: { name: 'migration and removal tooling against fake storage', run: 'node --test tests/access/premium-migration.test.mjs' },
};
const M = [
  { id: 'M1', defect: 'entitlement verification removed (any signed-in caller gets links)', file: 'supabase/functions/get-asset-url/index.ts', from: 'if (!v.ok) return json(req, { error: v.error }, v.status);', to: '', cmd: 'A' },
  { id: 'M2', defect: 'service worker bypassed: it answers every premium address from the network instead of the gateway', file: 'supabase/premium/gateway-sw.phase2.js', from: 'return r || fetch(req);', to: 'return fetch(req);', cmd: 'C' },
  { id: 'M2b', defect: 'service worker never intercepts (its fetch handler does nothing)', file: 'supabase/premium/gateway-sw.phase2.js', from: 'self.addEventListener("fetch", function (e) {\n  var req = e.request, url;', to: 'self.addEventListener("fetch", function (e) {\n  return; var req = e.request, url;', cmd: 'C' },
  { id: 'M3', defect: 'signing happens before authorization (links are minted, then the account is checked)', file: 'supabase/functions/get-asset-url/index.ts', from: '  const s = await snapshot(caller), v = assetAccess(', to: '  for (const p of clean) { try { await db!.storage.from(env("PREMIUM_BUCKET") || "ccu-premium").createSignedUrl(assetKey(p), 60); } catch { /* ignore */ } }\n  const s = await snapshot(caller), v = assetAccess(', cmd: 'A' },
  { id: 'M4', defect: 'server-side manifest check removed (any well-formed path is sent to the signer)', file: 'supabase/functions/get-asset-url/index.ts', from: 'if (!PREMIUM_PATHS.has(p)) { missing.push(p); continue; }', to: '', cmd: 'A' },
  { id: 'M4b', defect: 'gateway manifest check removed (every address counts as premium)', file: 'critical-care-universe/auth/gateway-core.js', from: 'if (cands[i] && set.has(cands[i])) return cands[i];', to: 'if (cands[i]) return cands[i];', cmd: 'B' },
  { id: 'M5', defect: 'signed-URL lifetime ceiling raised from 300 s to one day', file: 'supabase/functions/_shared/assets.mjs', from: 'Math.min(300, Math.max(30,', to: 'Math.min(86400, Math.max(30,', cmd: 'A' },
  { id: 'M5b', defect: 'default signed-URL lifetime raised from 60 s to one hour', file: 'supabase/functions/_shared/assets.mjs', from: ': 60; };', to: ': 3600; };', cmd: 'B' },
  { id: 'M6', defect: 'server accepts arbitrary paths (path validation call removed)', file: 'supabase/functions/get-asset-url/index.ts', from: 'if (paths.some((p) => !ASSET_PATH_OK(p))) return json(req, { error: "bad_path" }, 400);', to: '', cmd: 'A' },
  { id: 'M6b', defect: 'path validator accepts everything that is a string', file: 'supabase/functions/_shared/assets.mjs', from: '/^[A-Za-z0-9][A-Za-z0-9 /_.\\-]*$/.test(p) &&', to: 'true &&', cmd: 'B' },
  { id: 'M7', defect: 'public fallback enabled in strict mode (a file missing from storage is served from the public site)', file: 'critical-care-universe/auth/gateway-core.js', from: 'if (!l.ok && l.status === 404 && !strict) return null;', to: 'if (!l.ok && l.status === 404) return null;', cmd: 'B' },
  { id: 'M7b', defect: 'public fallback after a server failure (the 503 branch passes the request to the network)', file: 'critical-care-universe/auth/gateway-core.js', from: 'return deny(503, "try_again", false);                                      /* never a public fallback after a failure */', to: 'return null;', cmd: 'B' },
  { id: 'M8', defect: 'storage keys keep upper-case letters again (case-colliding names share a key on a case-insensitive store)', file: 'supabase/functions/_shared/assets.mjs', from: 'replace(/[^a-z0-9/_.\\-]/g,', to: 'replace(/[^A-Za-z0-9/_.\\-]/g,', cmd: 'B' },
  { id: 'M9', defect: 'upload reads the working-tree file even for case-colliding names (a case-insensitive checkout uploads the wrong bytes)', file: 'scripts/premium-inventory.mjs', from: 'if (FOLD.get(p.toLowerCase()) > 1)', to: 'if (false)', cmd: 'D' },
  { id: 'M10', defect: 'rate limiter disabled', file: 'supabase/functions/get-asset-url/index.ts', from: 'if (!lim.ok) {', to: 'if (false) {', cmd: 'A' },
  { id: 'M11', defect: 'caller can choose the storage bucket', file: 'supabase/functions/get-asset-url/index.ts', from: 'const bucket = env("PREMIUM_BUCKET") || "ccu-premium"', to: 'const bucket = String(body.bucket || env("PREMIUM_BUCKET") || "ccu-premium")', cmd: 'A' },
  { id: 'M12', defect: 'encoded slash accepted as a path separator in a premium address', file: 'critical-care-universe/auth/gateway-core.js', from: 'if (/%2f|%5c/i.test(p)) return null;', to: '', cmd: 'B' },
  { id: 'M13', defect: 'anonymous visitors are served (no session is treated as allowed): the gateway skips the sign-in check', file: 'critical-care-universe/auth/gateway-core.js', from: 'if (!c) return fail({ ok: false, status: 401, error: "sign_in_required" });', to: '', cmd: 'B' },
  { id: 'M14', defect: 'the legacy uploader guard is removed (the retired raw-key uploader runs without an override)', file: 'scripts/legacy/migrate-assets.legacy.mjs', from: 'if (!legacyAllowed()) {', to: 'if (false) {', cmd: 'E' },
  { id: 'M15', defect: 'the retired command at the old path succeeds again (exit 0)', file: 'scripts/migrate-assets.mjs', from: 'process.exit(2);', to: 'process.exit(0);', cmd: 'E' },
];
const results = [];
if (dirty()) { console.error('REFUSED: the working tree has uncommitted changes to tracked files. Commit or stash first.\n' + dirty()); process.exit(2); }
const baseline = {};
for (const k of new Set(M.filter((m) => !only.length || only.includes(m.id)).map((m) => m.cmd))) {
  const r = sh(CMD[k].run); baseline[k] = r.status === 0; console.log(`baseline ${k} (${CMD[k].name}): ${baseline[k] ? 'passes' : 'FAILS: mutation results for it would be meaningless'}`);
  if (!baseline[k]) { console.log((r.stdout || '').split('\n').filter((l) => /not ok|FAIL/.test(l)).slice(0, 5).join('\n')); }
}
for (const m of M) {
  if (only.length && !only.includes(m.id)) continue;
  if (!baseline[m.cmd]) { results.push({ ...m, status: 'NOT RUN (baseline failing)' }); continue; }
  const src = readFileSync(join(ROOT, m.file), 'utf8'), n = src.split(m.from).length - 1;
  if (n !== 1) { results.push({ ...m, status: `NOT RUN (pattern found ${n} times)` }); console.log(m.id, 'pattern found', n, 'times'); continue; }
  let r;
  try {
    writeFileSync(join(ROOT, m.file), src.replace(m.from, () => m.to));
    if (CMD[m.cmd].rebuild) sh('node scripts/bundle-edge-functions.mjs');
    r = sh(CMD[m.cmd].run);
  } finally {
    execFileSync('git', ['checkout', '--', '.'], { cwd: ROOT });
  }
  const out = (r.stdout || '') + (r.stderr || ''), caught = r.status !== 0 || r.error;
  const failing = [...out.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((x) => x[1]).concat([...out.matchAll(/^FAIL (\S+)/gm)].map((x) => x[1])).slice(0, 4);
  results.push({ ...m, status: caught ? 'CAUGHT' : 'SURVIVED', failing });
  console.log(`${m.id} ${caught ? 'CAUGHT  ' : 'SURVIVED'} ${m.defect}\n      ${failing.join('\n      ') || '(no failing test names parsed)'}`);
}
sh('node scripts/bundle-edge-functions.mjs');
const left = dirty(); if (left) { console.error('WORKING TREE NOT CLEAN AFTER RUN:\n' + left); process.exit(3); }
const surv = results.filter((r) => r.status === 'SURVIVED').length, caught = results.filter((r) => r.status === 'CAUGHT').length;
const md = `# Premium content: mutation test results (generated by tests/security/mutation-runner.mjs; implementation-team self-audit)

Each row is a deliberately introduced security defect. "CAUGHT" means a test that passes on the real code **failed** with the defect (the tests notice it); "SURVIVED" means no test noticed (a gap).
Run: ${new Date().toISOString().slice(0, 10)}, commit \`${execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()}\`. **${caught} caught, ${surv} survived, ${results.length - caught - surv} not run.** Every mutation was reverted (\`git checkout\`) and the working tree verified clean afterwards.

Test groups: ${Object.entries(CMD).map(([k, v]) => `**${k}** ${v.name}`).join('; ')}.

| # | Defect introduced | File | Group | Result | Tests that failed |
|---|---|---|---|---|---|
${results.map((r) => `| ${r.id} | ${r.defect} | \`${r.file}\` | ${r.cmd} | ${r.status} | ${(r.failing || []).map((f) => f.replace(/\|/g, '/')).join('; ') || ''} |`).join('\n')}

What this does and does not show: it shows these checks are exercised by tests that really run the code (Deno + PostgreSQL for the server, Chromium + a real service worker for the gateway). It does not show live protection, and static source checks are not counted as evidence here.
`;
writeFileSync(join(ROOT, arg('--out', 'supabase/PREMIUM-MUTATION-RESULTS.md')), md);
console.log(`\n${caught} caught, ${surv} survived. Report written.`);
process.exit(surv ? 1 : 0);
