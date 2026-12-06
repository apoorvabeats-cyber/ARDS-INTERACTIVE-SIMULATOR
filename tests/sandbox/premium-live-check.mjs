// Controlled LIVE verification of premium-content protection. READ-ONLY: it only issues GET/HEAD/POST-to-get-asset-url requests, never uploads, deletes or changes anything.
//   node tests/sandbox/premium-live-check.mjs --site https://criticalcareuniverse.in [--per-category 3] [--out report.json]
//                                              [--storage-url https://<ref>.supabase.co --anon-key-env CCU_ANON_KEY]
//                                              [--github owner/repo]
// Accounts (OPTIONAL, TEST ACCOUNTS ONLY, never a real customer): put session access tokens in the environment, never on the command line and never in a file in the repo:
//   CCU_TOKEN_UNENTITLED   a signed-in test account with no access
//   CCU_TOKEN_ENTITLED     a test account with active paid or beta access
//   CCU_TOKEN_EXPIRED      a test account whose paid access ended / beta revoked / trial over
// Tokens are only ever sent as an Authorization header to <storage-url>/functions/v1/get-asset-url and are never printed or written.
// Without tokens only the anonymous checks run. Each check says PROTECTED, EXPOSED or INCONCLUSIVE; a local test passing is NOT evidence of live protection, this script run against the real site is.
// Do not run against production without the owner's approval of the test accounts and the time window.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { build } from '../../scripts/premium-inventory.mjs';
import { assetKey } from '../../supabase/functions/_shared/assets.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const has = (n) => process.argv.includes(n);
const site = (arg('--site') || '').replace(/\/$/, ''), per = Math.max(1, Number(arg('--per-category', 3)));
const local = /^http:\/\/127\.0\.0\.1:\d+$/.test(site);
if (!/^https:\/\/[a-z0-9.-]+$/.test(site) && !local) { console.error('REFUSED: --site must be an https:// origin (or http://127.0.0.1:port for the self-test)'); process.exit(2); }
const sbUrl = (arg('--storage-url') || '').replace(/\/$/, '');
const anon = process.env[arg('--anon-key-env', 'CCU_ANON_KEY')] || '';
const T = { unentitled: process.env.CCU_TOKEN_UNENTITLED, entitled: process.env.CCU_TOKEN_ENTITLED, expired: process.env.CCU_TOKEN_EXPIRED };

const rows = build({ history: false }).rows.filter((r) => r.class === 'premium');
const cats = {}; for (const r of rows) (cats[r.type] ||= []).push(r);
const sample = []; for (const [t, list] of Object.entries(cats)) { const small = list.filter((r) => r.size < 3e6).concat(list); const seen = new Set(); for (const r of small) { if (seen.size >= per) break; if (!seen.has(r.path)) { seen.add(r.path); sample.push(r); } } }
const url = (p) => site + '/' + p.split('/').map(encodeURIComponent).join('/');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const report = { site, when: new Date().toISOString(), sampled: sample.length, results: [] };
const add = (check, path, verdict, detail) => { report.results.push({ check, path, verdict, detail }); console.log(`${verdict.padEnd(12)} ${check.padEnd(34)} ${path || ''} ${detail || ''}`); };
const get = async (u, o = {}) => { try { return await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30000), ...o }); } catch (e) { return { status: 0, error: e.name }; } };
const looksLikePremium = async (r, row) => {      // a 200/206 that carries real content (not a login page or the 404 bootstrap)
  if (!(r.status === 200 || r.status === 206)) return false;
  const ct = (r.headers.get('content-type') || '').toLowerCase(); if (row.type !== 'html' && ct.startsWith('text/html')) return false;
  if (row.type === 'html') { const t = await r.text(); return !/ccu-404|service worker|sign in to continue/i.test(t.slice(0, 4000)) && t.length > 200; }
  return true;
};

// 1. anonymous requests for each premium category: must not return the file
for (const row of sample) {
  const r = await get(url(row.path), { headers: { range: 'bytes=0-1023' } });
  if (r.status === 0) add('anonymous GET (site)', row.path, 'INCONCLUSIVE', 'network error ' + r.error);
  else if (await looksLikePremium(r, row)) add('anonymous GET (site)', row.path, 'EXPOSED', 'HTTP ' + r.status + ' ' + (r.headers.get('content-type') || ''));
  else add('anonymous GET (site)', row.path, 'PROTECTED', 'HTTP ' + r.status + ' (no premium content returned)');
}
// 2. the raw GitHub copy of the same files (the repository is public)
if (has('--github') || arg('--github')) {
  const repo = arg('--github', ''); if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { console.error('--github needs owner/repo'); process.exit(2); }
  for (const row of sample.slice(0, Math.max(5, Object.keys(cats).length))) {
    const r = await get(`https://raw.githubusercontent.com/${repo}/main/${row.path.split('/').map(encodeURIComponent).join('/')}`, { headers: { range: 'bytes=0-255' } });
    add('anonymous GET (raw GitHub, main)', row.path, r.status === 200 || r.status === 206 ? 'EXPOSED' : r.status === 0 ? 'INCONCLUSIVE' : 'PROTECTED', 'HTTP ' + r.status);
  }
}
// 3. the storage bucket: no anonymous listing, no public URL
if (sbUrl && anon) {
  const h = { apikey: anon, authorization: 'Bearer ' + anon };
  const l = await get(`${sbUrl}/storage/v1/object/list/ccu-premium`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ prefix: '', limit: 5 }) });
  let listed = false; if (l.status === 200) { try { listed = (await l.json()).length > 0; } catch (e) {} }
  add('anonymous bucket listing', 'ccu-premium', l.status === 0 ? 'INCONCLUSIVE' : listed ? 'EXPOSED' : 'PROTECTED', 'HTTP ' + l.status);
  for (const row of sample.slice(0, 5)) { const p = await get(`${sbUrl}/storage/v1/object/public/ccu-premium/${assetKey(row.path)}`); add('anonymous public-bucket URL', row.path, p.status === 200 ? 'EXPOSED' : p.status === 0 ? 'INCONCLUSIVE' : 'PROTECTED', 'HTTP ' + p.status); }
  const a = await get(`${sbUrl}/functions/v1/get-asset-url`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ paths: [sample[0].path] }) });
  add('anonymous get-asset-url (anon key only)', sample[0].path, a.status === 200 ? 'EXPOSED' : a.status === 0 ? 'INCONCLUSIVE' : 'PROTECTED', 'HTTP ' + a.status);
}
// 4. accounts: unentitled and expired must get no link; entitled must get a link that works, is bound to its file, and stops working
async function ask(token, paths) { return get(`${sbUrl}/functions/v1/get-asset-url`, { method: 'POST', headers: { apikey: anon, authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ paths }) }); }
if (sbUrl && anon) {
  for (const [who, tok] of Object.entries(T)) {
    if (!tok) { add('account: ' + who, '', 'NOT RUN', 'no token supplied'); continue; }
    if (who !== 'entitled') {
      for (const row of sample.slice(0, 3)) { const r = await ask(tok, [row.path]); let body = {}; try { body = await r.json(); } catch (e) {} add('account: ' + who + ' asks for a link', row.path, r.status === 200 && body.urls ? 'EXPOSED' : r.status === 0 ? 'INCONCLUSIVE' : 'PROTECTED', 'HTTP ' + r.status); }
    } else {
      const row = sample.find((r) => r.size < 3e6) || sample[0], r = await ask(tok, [row.path, sample[sample.length - 1].path]); let b = {}; try { b = await r.json(); } catch (e) {}
      if (r.status !== 200 || !b.urls || !b.urls[row.path]) { add('account: entitled gets a link', row.path, 'INCONCLUSIVE', 'HTTP ' + r.status + ' (is the account really entitled?)'); continue; }
      const f = await get(b.urls[row.path]); const buf = f.status === 200 ? Buffer.from(await f.arrayBuffer()) : null;
      add('account: entitled downloads its file', row.path, buf && sha(buf) === row.sha256 ? 'PROTECTED' : 'INCONCLUSIVE', buf ? (sha(buf) === row.sha256 ? 'bytes match the repository copy' : 'bytes differ') : 'HTTP ' + f.status);
      // Can a shared cache (the storage CDN, a proxy, the browser) keep a signed response past the link's life? This decides how long a revoked person could still fetch the file.
      if (f.status === 200) { const cc = (f.headers.get('cache-control') || '').toLowerCase(), cf = f.headers.get('cf-cache-status') || '', age = f.headers.get('age') || '';
        const maxAge = /max-age=(\d+)/.exec(cc), cacheable = !/no-store|private/.test(cc) && maxAge && Number(maxAge[1]) > 0;
        add('signed response cache headers', row.path, cacheable || /HIT/i.test(cf) ? 'INCONCLUSIVE' : 'PROTECTED', 'cache-control=' + (cc || '(none)') + (cf ? ' cf-cache-status=' + cf : '') + (age ? ' age=' + age : '') + (cacheable ? '  (cacheable: test replay after expiry, and ask the storage provider about edge caching)' : '')); }
      const other = Object.values(b.urls).find((u) => u !== b.urls[row.path]);
      if (other) { const sw = await get(b.urls[row.path].replace(/\/[^/?]+\?/, '/' + 'x'.repeat(8) + '?')); add('signed link cannot be pointed at another file', row.path, sw.status === 200 ? 'EXPOSED' : 'PROTECTED', 'HTTP ' + sw.status); }
      const ttl = Number(b.expiresInSeconds) || 60; add('signed link lifetime is short', row.path, ttl <= 300 ? 'PROTECTED' : 'EXPOSED', ttl + ' s');
      if (has('--wait-for-expiry')) { await new Promise((res) => setTimeout(res, (ttl + 5) * 1000)); const x = await get(b.urls[row.path]); add('expired link replay', row.path, x.status === 200 ? 'EXPOSED' : 'PROTECTED', 'HTTP ' + x.status + ' after ' + (ttl + 5) + ' s'); }
      else add('expired link replay', row.path, 'NOT RUN', 'add --wait-for-expiry');
    }
  }
}
const exposed = report.results.filter((r) => r.verdict === 'EXPOSED').length, inc = report.results.filter((r) => r.verdict === 'INCONCLUSIVE').length;
console.log(`\n${report.results.length} checks: ${exposed} EXPOSED, ${inc} INCONCLUSIVE, ${report.results.filter((r) => r.verdict === 'PROTECTED').length} PROTECTED, ${report.results.filter((r) => r.verdict === 'NOT RUN').length} not run.`);
console.log(exposed ? 'RESULT: EXPOSURE FOUND.' : inc ? 'RESULT: INCONCLUSIVE; do not claim protection.' : 'RESULT: no exposure found by THESE checks on this site at this time (a sample, not proof for every file).');
if (arg('--out')) writeFileSync(arg('--out'), JSON.stringify(report, null, 1) + '\n');
process.exit(exposed ? 1 : inc ? 3 : 0);
