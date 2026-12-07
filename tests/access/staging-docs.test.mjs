// The staging matrix must stay honest: every piece of "local evidence" must point at a file and a test title that really exist, the committed matrix must match its data, and nothing may claim a staging or sandbox run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ALL, LIFECYCLE } from '../../scripts/staging-matrix-data.mjs';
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
  for (const r of [...ALL, ...LIFECYCLE]) for (const ref of r.local || []) {
    const [file, title] = ref.split('::');
    if (!existsSync(root + file)) { bad.push((r.id || r.n) + ': no file ' + file); continue; }
    if (title && !titlesOf(file).some((t) => t.startsWith(norm(title)))) bad.push((r.id || r.n) + ': no test titled "' + title + '..." in ' + file);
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

test('the run record is honest: every scenario is BLOCKED or NOT RUN until a person records a staged result, and no PASS exists without evidence', () => {
  execFileSync('node', [root + 'scripts/build-staging-results.mjs', '--check'], { stdio: 'pipe' });
  const md = read('supabase/STAGING-RUN-RESULTS.md');
  const status = [...md.matchAll(/^- \*\*Status:\*\* (\w[\w ]*)$/gm)].map((m) => m[1]);
  assert.equal(status.length, 62);
  assert.ok(status.every((x) => x === 'BLOCKED' || x === 'NOT RUN'), 'no PASS/FAIL may be generated without a recorded staged result');
  assert.ok(!existsSync(root + 'scripts/staging-results.json'), 'staged results exist: review them (a PASS needs evidence) and update this test');
  for (const f of ['Objective', 'Environment', 'Preconditions', 'Steps', 'Expected', 'Actual', 'Status', 'Logs (redacted)']) assert.equal((md.match(new RegExp('\\*\\*' + f.replace(/[()]/g, '\\$&') + ':\\*\\*', 'g')) || []).length, 62, f);
  assert.ok(md.includes('(NOT staging evidence)'));
});

test('the setup checklist covers all nine integrations, has no checked box and no secret-looking value', () => {
  const c = read('supabase/STAGING-SETUP-CHECKLIST.md');
  for (const h of ['Separate Supabase staging project', 'Staging-only database and migrations', 'Staging-only Edge Function secrets', 'Razorpay Test Mode', 'Apple Sandbox', 'Google Play test track', 'Google Pub/Sub', 'Staging e-mail domain and mail sink', 'Native iOS and Android test builds']) assert.ok(c.includes(h), h);
  assert.ok(!/- \[x\]/i.test(c), 'a box is checked: only tick it with evidence');
  assert.ok(!/rzp_(test|live)_[A-Za-z0-9]{6,}/.test(c) && !/eyJ[A-Za-z0-9_-]{20,}/.test(c));
});

test('lifecycle map: 15 items, every referenced scenario exists, and the two uncovered items are declared as gaps', () => {
  assert.equal(LIFECYCLE.length, 15);
  const ids = new Set(ALL.map((r) => r.id));
  for (const l of LIFECYCLE) for (const id of l.sc) assert.ok(ids.has(id), l.n + ': unknown scenario ' + id);
  assert.deepEqual(LIFECYCLE.filter((l) => !l.sc.length).map((l) => l.n), [11, 15]);
  assert.ok(LIFECYCLE.filter((l) => !l.sc.length).every((l) => /NO dedicated staging scenario/.test(l.gap)));
});
