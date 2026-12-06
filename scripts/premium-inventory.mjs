// Premium content inventory: EVERY tracked file, classified deny-by-default, with the facts the exposure audit needs.
//   node scripts/premium-inventory.mjs [--write] [--check] [--history]
// Reads only the repository (and git). It uploads, deletes and fetches nothing.
// Classification (see supabase/premium/policy.json):
//   repo-internal    docs, tests, scripts, SQL, server source, build sources: not part of the product; never served by the app
//   public-required  what an ANONYMOUS visitor needs: landing, login, legal pages, brand, the gateway itself, and everything those pages statically load
//   premium          everything else that is deployed (deny by default): a new file is premium until a rule says otherwise
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, extname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const ROOT = process.env.CCU_ROOT || join(fileURLToPath(new URL('.', import.meta.url)), '..');
const POLICY_FILE = join(ROOT, 'supabase/premium/policy.json');
export const policy = () => JSON.parse(readFileSync(POLICY_FILE, 'utf8'));
const git = (args, opts = {}) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
/** The bytes of a tracked file. Normally the working-tree file; for a path whose name differs from another tracked path only in letter case, the committed (git index) bytes: on a case-insensitive
 *  checkout (macOS, Windows) the two names are ONE file on disk, so reading the disk would silently return the other file's contents. */
let FOLD = null;
export function bytesOf(p) {
  if (!FOLD) { FOLD = new Map(); for (const f of git(['ls-files', '-z']).split('\0').filter(Boolean)) { const k = f.toLowerCase(); FOLD.set(k, (FOLD.get(k) || 0) + 1); } }
  if (FOLD.get(p.toLowerCase()) > 1) return execFileSync('git', ['cat-file', 'blob', ':' + p], { cwd: ROOT, maxBuffer: 1 << 29 });
  return readFileSync(join(ROOT, p));
}
export const tracked = () => git(['ls-files', '-z']).split('\0').filter(Boolean).filter((p) => existsSync(join(ROOT, p))).sort();

const TEXT = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.md', '.txt', '.csv', '.py', '.ts', '.sql', '.yml', '.yaml']);
const REF_EXT = 'html|htm|js|mjs|css|json|glb|gltf|bin|jpg|jpeg|png|webp|svg|gif|ico|mp3|mp4|webm|wav|ogg|m4a|pdf|csv|woff2?|ttf|txt|webmanifest|wasm';
const REF = new RegExp('(?:["\'`(=\\s,]|^)((?:\\.{0,2}/|/)?[A-Za-z0-9_@%+\\-.~]+(?:/[A-Za-z0-9_@%+\\-.~ ]+)*\\.(?:' + REF_EXT + '))(?=[?#"\'`)\\s,;]|$)', 'g');
export const TYPE = (p) => { const e = extname(p).toLowerCase().slice(1); return { html: 'html', htm: 'html', js: 'javascript', mjs: 'javascript', css: 'css', json: 'json', webmanifest: 'json', glb: 'model', gltf: 'model', bin: 'model', jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', svg: 'image', gif: 'image', ico: 'image', mp3: 'audio', wav: 'audio', ogg: 'audio', m4a: 'audio', mp4: 'video', webm: 'video', mov: 'video', pdf: 'pdf', csv: 'data', txt: 'text', md: 'doc', py: 'source', ts: 'source', sql: 'source', woff: 'font', woff2: 'font', ttf: 'font' }[e] || (e || 'none'); };

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const glob = (pat) => new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*').replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*') + '$');

/** Static references found in a text file, resolved against the file's own directory (or the site root for "/x"). Only paths that exist in the repository count. */
export function referencesOf(path, text, all) {
  const out = new Set(), dir = posix.dirname(path);
  for (const m of text.matchAll(REF)) {
    let r = m[1].replace(/%20/g, ' ');
    if (/^(?:https?:|data:|mailto:|\/\/)/.test(r) || r.includes('://')) continue;
    const cands = r.startsWith('/') ? [r.slice(1)] : [posix.normalize(posix.join(dir, r))];
    for (const c of cands) if (all.has(c) && c !== path) out.add(c);
  }
  return out;
}

export function build({ history = true } = {}) {
  const pol = policy(), files = tracked(), all = new Set(files);
  const meta = new Map(), refs = new Map(), rev = new Map();
  for (const p of files) {
    const buf = bytesOf(p); meta.set(p, { size: buf.length, sha256: sha256(buf), type: TYPE(p) });
    if (TEXT.has(extname(p).toLowerCase()) && buf.length < 6e6 && !(pol.noScan || []).includes(p)) /* noScan: files that merely LIST names (the gateway manifest) do not load anything */ { const r = referencesOf(p, buf.toString('utf8'), all); refs.set(p, r); for (const q of r) (rev.get(q) || rev.set(q, new Set()).get(q)).add(p); }
  }
  const internal = pol.repoInternal.map(glob), allow = pol.publicRequired.map(glob), roots = pol.publicRoots;
  const isInternal = (p) => internal.some((g) => g.test(p));
  // public closure: what the anonymous roots statically load (internal files never join it)
  const stop = new Set(pol.publicStop || []), pub = new Set(); const q = roots.filter((r) => all.has(r)); while (q.length) { const p = q.pop(); if (pub.has(p) || isInternal(p) || stop.has(p)) continue; pub.add(p); for (const n of refs.get(p) || []) q.push(n); }
  const cls = (p) => isInternal(p) ? 'repo-internal' : pub.has(p) || allow.some((g) => g.test(p)) ? 'public-required' : 'premium';
  const pages = files.filter((p) => TYPE(p) === 'html' && cls(p) === 'premium');
  // which premium pages reach each file (transitively)
  const usedBy = new Map();
  for (const pg of pages) { const seen = new Set([pg]), st = [pg]; while (st.length) { const p = st.pop(); for (const n of refs.get(p) || []) if (!seen.has(n)) { seen.add(n); st.push(n); } } for (const f of seen) (usedBy.get(f) || usedBy.set(f, new Set()).get(f)).add(pg); }
  let hist = null;
  if (history) {
    const lines = git(['log', 'origin/main', '--name-only', '--pretty=format:@%H', '--no-renames']).split('\n'), first = new Map(); let cur = null, n = new Map();
    for (const l of lines) { if (l[0] === '@') cur = l.slice(1, 9); else if (l) { n.set(l, (n.get(l) || 0) + 1); first.set(l, cur); } }
    const onMain = new Set(git(['ls-tree', '-r', '--name-only', 'origin/main']).split('\n').filter(Boolean));
    hist = { commits: n, first, onMain, ever: new Set(n.keys()) };
  }
  const removedFile = join(ROOT, 'supabase/premium/removed.json'), removed = existsSync(removedFile) ? JSON.parse(readFileSync(removedFile, 'utf8')).files || {} : {};
  const rows = files.map((p) => {
    const m = meta.get(p), c = cls(p), by = [...(usedBy.get(p) || [])].sort(), refd = [...(rev.get(p) || [])];
    return {
      path: p, type: m.type, size: c === 'repo-internal' ? 0 : m.size, sha256: c === 'repo-internal' ? '' : m.sha256, class: c,      // docs/tests/scripts change constantly and are never served: no size or hash, so editing them never makes the audit stale
      module: p.includes('/') ? p.split('/').slice(0, p.startsWith('critical-care-universe/') ? 2 : 1).join('/') : '(root)',
      used_by_pages: by.length, used_by_example: by.slice(0, 3).join(' | '),
      referenced_from_types: [...new Set(refd.map(TYPE))].sort().join('+') || 'none (unreferenced or loaded dynamically)',
      history: hist ? {
        raw_github_url: hist.onMain.has(p) ? 'yes: on main (public repo: raw.githubusercontent.com, any commit)' : 'not on main: only on public branches (raw URLs work for any branch of a public repo)',
        live_site: hist.onMain.has(p) ? 'yes: published (GitHub Pages serves main)' : 'no: not on main, so not published yet',
        cdn_cache: 'GitHub Pages edge + browser cache, about 10 minutes (set by GitHub; not verifiable from here)',
        in_main_history: hist.ever.has(p) ? 'yes: ' + hist.commits.get(p) + ' commit(s) on main, first ' + hist.first.get(p) : 'no',
      } : null,
    };
  });
  for (const [p, m] of Object.entries(removed)) if (!all.has(p)) rows.push({ path: p, type: TYPE(p), size: m.size, sha256: m.sha256, class: 'premium', module: p.includes('/') ? p.split('/').slice(0, p.startsWith('critical-care-universe/') ? 2 : 1).join('/') : '(root)', used_by_pages: 0, used_by_example: '', referenced_from_types: 'removed from the public tree (private storage only)', history: hist ? { raw_github_url: 'removed from main; earlier versions remain in history', live_site: 'no: removed', cdn_cache: 'stale edge copies for about 10 minutes', in_main_history: hist.ever.has(p) ? 'yes: ' + hist.commits.get(p) + ' commit(s) on main, first ' + hist.first.get(p) : 'no' } : null });
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const deletedPremium = hist ? [...hist.ever].filter((p) => !all.has(p)) : [];
  return { rows, refs, rev, pub, pol, deletedPremium, hist };
}

const csv = (rows) => { const cols = Object.keys(rows[0]).filter((c) => c !== 'history'), q = (s) => '"' + String(s).replace(/"/g, '""') + '"'; return cols.join(',') + '\n' + rows.map((r) => cols.map((c) => q(r[c])).join(',')).join('\n') + '\n'; };
const mb = (b) => (b / 1048576).toFixed(1);
export function report(b) {
  const prem = b.rows.filter((r) => r.class === 'premium'), by = (k, rows = prem) => Object.entries(rows.reduce((a, r) => (a[r[k]] = (a[r[k]] || 0) + 1, a), {})).sort((x, y) => y[1] - x[1]);
  const size = (rows) => rows.reduce((a, r) => a + r.size, 0);
  let md = `# Premium content exposure audit (generated by scripts/premium-inventory.mjs: do not edit)\n\nEvery tracked file is classified by a deny-by-default policy (\`supabase/premium/policy.json\`). The full per-file table is \`supabase/premium/inventory.csv\`.\n\n`;
  md += `**Recalculated exposure: ${prem.length} premium files, ${mb(size(prem))} MB.** (The earlier audit counted 352 files / 219.6 MB because it treated images, scripts, styles and shell/universe code as "app" content. Those are deployed from the same public tree and are counted here.)\n\n`;
  md += `| Class | Files | MB |\n|---|---|---|\n` + ['premium', 'public-required', 'repo-internal'].map((c) => { const r = b.rows.filter((x) => x.class === c); return `| ${c} | ${r.length} | ${c === 'repo-internal' ? 'n/a' : mb(size(r))} |`; }).join('\n') + '\n\n';
  md += `Premium files by type:\n\n| Type | Files | MB |\n|---|---|---|\n` + by('type').map(([t, n]) => `| ${t} | ${n} | ${mb(size(prem.filter((r) => r.type === t)))} |`).join('\n') + '\n\n';
  md += `Premium files by module:\n\n| Module | Files | MB |\n|---|---|---|\n` + by('module').map(([t, n]) => `| ${t} | ${n} | ${mb(size(prem.filter((r) => r.module === t)))} |`).join('\n') + '\n\n';
  md += `Premium HTML pages: ${prem.filter((r) => r.type === 'html').length}. Premium files that no page references statically (loaded dynamically or orphaned): ${prem.filter((r) => r.type !== 'html' && r.referenced_from_types.startsWith('none')).length}.\n\nPublic exposure paths, git history and the live-site spot checks are in \`PREMIUM-HISTORY-EXPOSURE.md\` (a dated snapshot, regenerated with \`--write\`).\n`;
  return md;
}
export function historyReport(b) {
  const prem = b.rows.filter((r) => r.class === 'premium'), on = prem.filter((r) => r.history.live_site.startsWith('yes')).length, inH = prem.filter((r) => r.history.in_main_history.startsWith('yes')).length;
  const gone = b.deletedPremium.filter((p) => !/^(supabase|tests|scripts|\.github)\//.test(p));
  return `# Premium content: public exposure paths and git history (snapshot generated by scripts/premium-inventory.mjs --write)\n\nSnapshot of \`origin/main\` at generation time. Per-file detail: \`supabase/premium/exposure-history.csv\`.\n\n- Premium files published by GitHub Pages from main (anonymous, no login): **${on} of ${prem.length}**.\n- Premium files downloadable through raw.githubusercontent.com and \`git clone\` (the repository is public): **${prem.length}**.\n- Premium files present in main's public history: **${inH}**. Every earlier version of every one of them is also public.\n- Files that were deleted from the tree but remain in main's history: **${gone.length}** (excluding repository-internal paths).\n- CDN: GitHub Pages serves through an edge cache with a browser cache of about 10 minutes; removing a file from the site leaves cached copies for about that long. Not verifiable from the build environment.\n- Deleting files from the tree never removes them from history: see PREMIUM-MIGRATION-PLAN.md, "History".\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const b = build({ history: !process.argv.includes('--no-history') }), out = join(ROOT, 'supabase/premium');
  const c = csv(b.rows), md = report(b);
  if (process.argv.includes('--check')) { const ok = existsSync(out + '/inventory.csv') && readFileSync(out + '/inventory.csv', 'utf8') === c && readFileSync(join(ROOT, 'supabase/PREMIUM-EXPOSURE-AUDIT.md'), 'utf8') === md; console.log(ok ? 'inventory up to date' : 'INVENTORY OUT OF DATE'); process.exit(ok ? 0 : 1); }
  if (process.argv.includes('--write')) {
    writeFileSync(out + '/inventory.csv', c); writeFileSync(join(ROOT, 'supabase/PREMIUM-EXPOSURE-AUDIT.md'), md);
    if (b.hist) { writeFileSync(out + '/exposure-history.csv', csv(b.rows.map((r) => ({ path: r.path, class: r.class, ...r.history })))); writeFileSync(join(ROOT, 'supabase/PREMIUM-HISTORY-EXPOSURE.md'), historyReport(b)); }
  }
  console.log(md);
}
