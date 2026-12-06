// Removes the PUBLIC copies of premium files from the repository's current tree, but only after the private copies have been verified byte for byte.
//   node scripts/premium-remove-public-copies.mjs                     dry run (default): checks everything and lists what would be removed; changes nothing
//   node scripts/premium-remove-public-copies.mjs --apply --confirm REMOVE-PUBLIC-COPIES --backup-sha256 <sha256 of your private backup archive>
// It refuses unless ALL of these hold:
//   * supabase/premium/verified-upload.json (written by premium-migrate.mjs --verify) covers EVERY premium file, and each recorded SHA-256 equals the file in the tree today
//   * you name the SHA-256 of a private backup archive of the premium files (scripts/premium-backup.sh), so the originals exist somewhere outside this public repository
//   * the confirmation word is given
// It runs `git rm` (the files stay in git history: see PREMIUM-MIGRATION-PLAN.md "History"), records them in supabase/premium/removed.json, and switches the gateway to strict mode
// (a premium file missing from private storage is then "not found", never served publicly). It does not commit, push, deploy or touch any server.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build, ROOT } from './premium-inventory.mjs';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const has = (n) => process.argv.includes(n);
const sha = (b) => createHash('sha256').update(b).digest('hex');

export function check() {
  const problems = [], rows = build({ history: false }).rows.filter((r) => r.class === 'premium' && !r.referenced_from_types.startsWith('removed'));
  const vf = join(ROOT, 'supabase/premium/verified-upload.json');
  if (!existsSync(vf)) return { problems: ['supabase/premium/verified-upload.json does not exist: upload and verify first (premium-migrate.mjs --upload, then --verify)'], rows };
  const v = JSON.parse(readFileSync(vf, 'utf8'));
  for (const r of rows) {
    const rec = v.files && v.files[r.path];
    if (!rec) problems.push('not verified in private storage: ' + r.path);
    else if (rec.sha256 !== sha(readFileSync(join(ROOT, r.path))) || rec.size !== r.size) problems.push('private copy differs from the file in the tree: ' + r.path);
  }
  return { problems, rows, verified: v };
}
if (process.argv[1] && process.argv[1].endsWith('premium-remove-public-copies.mjs')) {
  const { problems, rows } = check();
  const mb = (rows.reduce((a, r) => a + r.size, 0) / 1048576).toFixed(1);
  if (problems.length) { console.log('NOT READY TO REMOVE. ' + problems.length + ' problem(s):'); problems.slice(0, 20).forEach((p) => console.log('  - ' + p)); if (problems.length > 20) console.log('  ...'); process.exit(1); }
  if (!has('--apply')) { console.log(`DRY RUN: every one of ${rows.length} premium files (${mb} MB) is verified in private storage. With --apply --confirm REMOVE-PUBLIC-COPIES --backup-sha256 <hash> this would run git rm on them and set the gateway to strict. Nothing was changed.`); process.exit(0); }
  const bk = arg('--backup-sha256');
  if (arg('--confirm') !== 'REMOVE-PUBLIC-COPIES') { console.error('REFUSED: add --confirm REMOVE-PUBLIC-COPIES'); process.exit(2); }
  if (!/^[0-9a-f]{64}$/.test(bk || '')) { console.error('REFUSED: --backup-sha256 must be the SHA-256 of a private backup archive of the premium files'); process.exit(2); }
  const removed = Object.fromEntries(rows.map((r) => [r.path, { size: r.size, sha256: r.sha256 }]));
  writeFileSync(join(ROOT, 'supabase/premium/removed.json'), JSON.stringify({ version: 1, backupArchiveSha256: bk, files: removed }, null, 1) + '\n');
  for (let i = 0; i < rows.length; i += 100) execFileSync('git', ['rm', '-q', '--', ...rows.slice(i, i + 100).map((r) => r.path)], { cwd: ROOT });
  const mf = join(ROOT, 'critical-care-universe/auth/premium-manifest.json'), m = JSON.parse(readFileSync(mf, 'utf8')); m.mode = 'strict'; writeFileSync(mf, JSON.stringify(m, null, 1) + '\n');
  console.log(`Removed ${rows.length} public copies from the tree (git rm). The gateway is now STRICT. Review with git status, run the tests, and commit. History is unchanged.`);
}
