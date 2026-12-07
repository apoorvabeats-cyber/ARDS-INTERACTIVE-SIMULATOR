// Orchestrates the Apple verification run under Deno. Node creates the throw-away certificate chains and starts REAL OCSP responders (openssl) and a few broken ones; Deno then runs
// the production verification modules (supabase/functions/_shared/applejws.mjs, appleapi.mjs, storeio.ts) with `npm:@apple/app-store-server-library`, exactly as Supabase Edge Functions load it.
// No network beyond the npm registry and 127.0.0.1 is used. Usage: node run-apple-deno.mjs   (DENO=/path/to/deno to choose the binary). PostgreSQL is not used, so this runs fine as root.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePki, freePorts, txPayload, notificationPayload, BUNDLE, APP_ID } from '../db/apple-pki.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), DAY = 864e5;
const denoBin = process.env.DENO || (existsSync(join(HERE, 'node_modules/.bin/deno')) ? join(HERE, 'node_modules/.bin/deno') : 'deno');
const b64 = (u8) => Buffer.from(u8).toString('base64');
const cases = [], closers = [];
const add = (c) => cases.push(c);
const mk = (pki, opts = {}) => ({ rootDerB64: b64(pki.rootDer), rootSha256: pki.rootSha256, tx: pki.sign(txPayload({ id: '2000000000000077' })), note: pki.sign(notificationPayload(pki, { tx: txPayload({ id: '2000000000000077' }) })), ...opts });

// 1. chain, signature, bundle, environment: no certificate-status checks (a verifier built with onlineChecks=false)
const good = makePki(), attacker = makePki(), expired = makePki({ leafFrom: Date.now() - 400 * DAY, leafTo: Date.now() - 10 * DAY });
add({ name: 'good chain verifies', ...mk(good), online: false, expect: { ok: true } });
add({ name: 'untrusted chain refused', ...mk(attacker), rootDerB64: b64(good.rootDer), rootSha256: good.rootSha256, online: false, expect: { code: 'signature_or_chain_invalid' } });
add({ name: 'expired leaf refused', ...mk(expired), online: false, expect: { code: 'bad_certificate' } });
{ const [h, , s] = good.sign(txPayload()).split('.'); const forged = Buffer.from(JSON.stringify(txPayload({ price: 1 }))).toString('base64url'); add({ name: 'tampered payload refused', ...mk(good), tx: h + '.' + forged + '.' + s, only: 'tx', online: false, expect: { code: 'signature_or_chain_invalid' } }); }
add({ name: 'wrong bundle refused', ...mk(good), tx: good.sign(txPayload({ bundleId: 'com.other.app' })), only: 'tx', online: false, expect: { code: 'wrong_app' } });
add({ name: 'Production data refused by a Sandbox-only verifier', ...mk(good), tx: good.sign(txPayload({ environment: 'Production' })), only: 'tx', environments: ['Sandbox'], online: false, expect: { code: 'wrong_environment' } });

// 2. certificate status (OCSP) against REAL openssl responders over HTTP, run from inside Deno (node-fetch under Deno's Node compatibility layer)
const ocspCase = async (name, revoke, expect, tweak) => {
  const [pl, pi] = await freePorts(2); const pki = makePki({ ocspLeaf: `http://127.0.0.1:${pl}/`, ocspInter: `http://127.0.0.1:${pi}/` });
  if (revoke) pki.revoke(revoke);
  const rs = [pki.ocspResponder('leaf', pl), pki.ocspResponder('inter', pi)]; closers.push(...rs.map((r) => r.close)); await rs[0].ready();
  add({ name, ...mk(pki), online: true, expect, ...(tweak ?? {}) });
};
await ocspCase('OCSP: all certificates good', null, { ok: true });
await ocspCase('OCSP: revoked leaf refused', 'leaf', { code: 'certificate_status_failed' });
await ocspCase('OCSP: revoked intermediate refused', 'inter', { code: 'certificate_status_failed' });
{ const pki = makePki({ ocsp: 'http://127.0.0.1:9/' }); add({ name: 'OCSP: unreachable responder is retryable', ...mk(pki), online: true, expect: { code: 'verification_unavailable', retryable: true } }); }
{ const sv = createServer((q, r) => { q.resume(); r.writeHead(500); r.end('boom'); }); await new Promise((r) => sv.listen(0, '127.0.0.1', r)); closers.push(() => new Promise((r) => sv.close(r)));
  const pki = makePki({ ocsp: `http://127.0.0.1:${sv.address().port}/` }); add({ name: 'OCSP: HTTP 500 is retryable', ...mk(pki), online: true, expect: { code: 'verification_unavailable', retryable: true } }); }


// 3. certificate-status FRESHNESS (answers built by tests/db/mkocsp.py, served over HTTP): the same policy must hold under Deno, for every backend
const pyOcspCase = async (name, leafOpts, expect) => {
  const [pl, pi] = await freePorts(2); const pki = makePki({ ocspLeaf: `http://127.0.0.1:${pl}/`, ocspInter: `http://127.0.0.1:${pi}/` });
  const answer = (which, o) => execFileSync('python3', ['-W', 'ignore', join(HERE, '../db/mkocsp.py'), JSON.stringify({ dir: pki.dir, which, ...o })], { maxBuffer: 1 << 24 });
  const serve = async (port, body) => { const sv = createServer((q, r) => { q.resume(); q.on('end', () => { r.writeHead(200, { 'Content-Type': 'application/ocsp-response' }); r.end(body); }); }); await new Promise((r) => sv.listen(port, '127.0.0.1', r)); closers.push(() => new Promise((r) => { sv.closeAllConnections?.(); sv.close(r); })); };
  await serve(pl, answer('leaf', leafOpts)); await serve(pi, answer('inter', {}));
  add({ name, ...mk(pki), online: true, expect });
};
await pyOcspCase('OCSP freshness: fresh answer accepted', {}, { ok: true });
await pyOcspCase('OCSP freshness: 2-day-old answer refused', { thisUpdate: -172800, nextUpdate: -86400 }, { code: 'certificate_status_failed' });
await pyOcspCase('OCSP freshness: nextUpdate passed 10 minutes ago refused', { thisUpdate: -3600, nextUpdate: -600 }, { code: 'certificate_status_failed' });
await pyOcspCase('OCSP freshness: future-dated answer refused', { thisUpdate: 3600, nextUpdate: 90000 }, { code: 'certificate_status_failed' });
await pyOcspCase('OCSP freshness: answer without nextUpdate refused', { noNext: true }, { code: 'certificate_status_failed' });

// 4. chain policy and strict base64url, under Deno
{ const p = makePki({ interBase: 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature' }); add({ name: 'intermediate without keyCertSign refused', ...mk(p), online: false, expect: { code: 'signature_or_chain_invalid' } }); }
{ const p = makePki({ leafBase: 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature' }); add({ name: 'leaf that is a CA refused', ...mk(p), online: false, expect: { code: 'signature_or_chain_invalid' } }); }
{ const [h, pl, s] = good.sign(txPayload({ id: '2000000000000078' })).split('.'); add({ name: 'signature in the standard alphabet with padding refused', ...mk(good), tx: [h, pl, Buffer.from(s, 'base64url').toString('base64')].join('.'), only: 'tx', online: false, expect: { code: 'signature_or_chain_invalid' } }); }

const dir = mkdtempSync(join(tmpdir(), 'apple-deno-')), fixtures = join(dir, 'fixtures.json');
writeFileSync(fixtures, JSON.stringify({ bundle: BUNDLE, appId: APP_ID, cases, testChainJws: good.sign(txPayload()) }));
const env = { ...process.env, FIXTURES: fixtures, DENO_CERT: process.env.DENO_CERT || (existsSync(join(homedir(), '.ccr/ca-bundle.crt')) ? join(homedir(), '.ccr/ca-bundle.crt') : '') };
if (!env.DENO_CERT) delete env.DENO_CERT;
console.log(execFileSync(denoBin, ['--version'], { env }).toString().split('\n')[0]);
// Backends: "auto" is what the Edge Function picks by probing the runtime; "pure" is forced; "official" is only run where the probe says this Deno supports it (on Deno 2.1.4 it cannot: tests/runtime/README.md).
const backends = (process.env.APPLE_BACKENDS || 'auto,pure,official').split(',');
let code = 0;
for (const b of backends) {
  console.log('\n=== backend: ' + b + ' ===');
  const child = spawn(denoBin, ['test', '-A', '--no-lock', join(HERE, 'apple-deno.test.ts')], { cwd: HERE, env: { ...env, APPLE_BACKEND: b }, stdio: 'inherit' });
  const c = await new Promise((r) => child.on('exit', r));
  if (c !== 0 && b === 'official' && process.env.OFFICIAL_MAY_FAIL === '1') console.log('(official backend failures tolerated on this runtime: OFFICIAL_MAY_FAIL=1)');
  else if (c !== 0) code = c ?? 1;
}
await Promise.all(closers.map((c) => c()));
process.exit(code);
