// The live-check script, exercised against local fake servers: it must report EXPOSED when a premium file is served, PROTECTED when it is not,
// and never print or write a token. (This tests the CHECKER; the real result needs the real site, see supabase/PREMIUM-LIVE-VERIFICATION.md.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const run = (args, env = {}) => new Promise((res) => { const c = spawn('node', [join(REPO, 'tests/sandbox/premium-live-check.mjs'), ...args], { cwd: REPO, env: { PATH: process.env.PATH, ...env } }); let o = ''; c.stdout.on('data', (d) => (o += d)); c.stderr.on('data', (d) => (o += d)); c.on('close', (code) => res({ code, out: o })); });
const serve = (h) => new Promise((r) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => r(s)); });

test('a site that serves premium files anonymously is reported EXPOSED (exit 1)', async () => {
  const s = await serve((q, r) => { r.writeHead(200, { 'content-type': q.url.endsWith('.html') ? 'text/html' : 'application/octet-stream' }); r.end('x'.repeat(5000)); });
  const o = await run(['--site', 'http://127.0.0.1:' + s.address().port, '--per-category', '1']); s.close();
  assert.equal(o.code, 1, o.out); assert.match(o.out, /EXPOSED/); assert.match(o.out, /RESULT: EXPOSURE FOUND/);
});
test('a site that answers 404/401 for them is PROTECTED (exit 0) and the 404 bootstrap page is not mistaken for content', async () => {
  const s = await serve((q, r) => { if (q.url.endsWith('.html')) { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<html>ccu-404 service worker bootstrap ' + ' '.repeat(300) + '</html>'); } r.writeHead(401); r.end(); });
  const o = await run(['--site', 'http://127.0.0.1:' + s.address().port, '--per-category', '1']); s.close();
  assert.equal(o.code, 0, o.out); assert.doesNotMatch(o.out, /EXPOSED\s/); assert.match(o.out, /no exposure found by THESE checks/);
});
test('an unreachable site is INCONCLUSIVE, never reported as protected (exit 3)', async () => {
  const o = await run(['--site', 'http://127.0.0.1:1', '--per-category', '1']); assert.equal(o.code, 3, o.out); assert.match(o.out, /INCONCLUSIVE; do not claim protection/);
});
test('it refuses an http site that is not the local self-test, and tokens never appear in output', async () => {
  assert.equal((await run(['--site', 'http://example.com'])).code, 2);
  const s = await serve((q, r) => { r.writeHead(404); r.end('{}'); });
  const tok = 'SECRET-TOKEN-VALUE-123';
  const o = await run(['--site', 'http://127.0.0.1:' + s.address().port, '--per-category', '1'], { CCU_TOKEN_ENTITLED: tok, CCU_TOKEN_UNENTITLED: tok, CCU_TOKEN_EXPIRED: tok }); s.close();
  assert.ok(!o.out.includes(tok));
});
test('with test accounts: an unentitled account that is given a link is EXPOSED; one that is refused is PROTECTED', async () => {
  let ok = false;
  const sb = await serve((q, r) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { r.writeHead(ok ? 200 : 402, { 'content-type': 'application/json' }); r.end(ok ? JSON.stringify({ ok: true, urls: { x: 'https://x' } }) : '{"error":"subscription_required"}'); }); });
  const site = await serve((q, r) => { r.writeHead(404); r.end(); });
  const args = ['--site', 'http://127.0.0.1:' + site.address().port, '--per-category', '1'];
  // --storage-url must be https for real use; the checker only talks to what it is given, so a local fake is fine here
  const env = { CCU_ANON_KEY: 'anon', CCU_TOKEN_UNENTITLED: 't' };
  let o = await run([...args, '--storage-url', 'http://127.0.0.1:' + sb.address().port], env); assert.match(o.out, /account: unentitled asks for a link\s+\S+\s+HTTP 402/); assert.doesNotMatch(o.out, /EXPOSED\s+account/);
  ok = true;
  o = await run([...args, '--storage-url', 'http://127.0.0.1:' + sb.address().port], env); assert.match(o.out, /EXPOSED\s+account: unentitled/); assert.equal(o.code, 1);
  site.close(); sb.close();
});
