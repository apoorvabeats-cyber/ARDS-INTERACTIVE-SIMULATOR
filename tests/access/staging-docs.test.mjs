// The staging matrix must stay honest: every piece of "local evidence" must point at a file and a test title that really exist, the committed matrix must match its data, and nothing may claim a staging or sandbox run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ALL } from '../../scripts/staging-matrix-data.mjs';
const root = new URL('../../', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
// Real test titles only (test(' / it(' / describe(' string literals, python def names), never a substring anywhere in the file.
const titlesOf = (file) => { const src = read(file); const out = [];
  for (const m of src.matchAll(/\b(?:test|it|describe)(?:\.[a-z]+)?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) out.push(norm(m[2]));
  for (const m of src.matchAll(/^\s*(?:async\s+)?def\s+(\w+)/gm)) out.push(norm(m[1]));
  return out; };

test('the matrix has the planned 62 scenarios with every required field and unique ids', () => {
  assert.equal(ALL.length, 62);
  assert.deepEqual(['A', 'B', 'C', 'D', 'E', 'F'].map((k) => ALL.filter((r) => r.group === k).length), [8, 10, 10, 13, 11, 10]);
  assert.equal(new Set(ALL.map((r) => r.id)).size, 62);
  for (const r of ALL) for (const f of ['title', 'pre', 'action', 'backend', 'ent', 'audit', 'ui', 'real']) assert.ok(r[f] && r[f].length > 3, r.id + ' misses ' + f);
});

test('every local evidence reference points at a real file and a real test title or phrase', () => {
  const bad = [];
  for (const r of ALL) for (const ref of r.local || []) {
    const [file, title] = ref.split('::');
    if (!existsSync(root + file)) { bad.push(r.id + ': no file ' + file); continue; }
    if (title && !titlesOf(file).some((t) => t.startsWith(norm(title)))) bad.push(r.id + ': no test titled "' + title + '..." in ' + file);
  }
  assert.deepEqual(bad, []);
});

test('the generated matrix and csv are up to date, and every scenario is NOT RUN', () => {
  execFileSync('node', [root + 'scripts/build-staging-matrix.mjs', '--check'], { stdio: 'pipe' });
  const md = read('supabase/STAGING-TEST-MATRIX.md');
  assert.equal((md.match(/- \*\*Status:\*\* NOT RUN/g) || []).length, 62);
  assert.ok(!/\*\*Status:\*\* (PASS|FAIL)/.test(md), 'no staging pass or fail may be recorded without a run');
});

test('the guide names the secrets only by NAME, and the repo ignores staging env files', () => {
  const g = read('supabase/STAGING-GUIDE.md');
  assert.ok(!/rzp_(test|live)_[A-Za-z0-9]{6,}/.test(g), 'no key-looking value');
  assert.ok(!/eyJ[A-Za-z0-9_-]{20,}/.test(g), 'no token-looking value');
  assert.ok(/\.env\.staging/.test(read('.gitignore')));
  for (const s of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET']) assert.ok(g.includes(s), s);
});
