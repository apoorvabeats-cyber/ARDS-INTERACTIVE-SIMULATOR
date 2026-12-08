// Every app page must load the access check (auth/guard.js), so the free-trial clock keeps running on whatever page the person is using.
// A page that lacks it neither counts trial time nor checks access. The only pages without it are listed here, each with a reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUARD = join(ROOT, 'critical-care-universe/auth/guard.js');
const NO_GUARD = new Map([
  ['404.html', 'a missing address: a plain "not found" page'],
  ['critical-care-universe/index.html', 'the sign-in and start page: it loads the access client itself'],
  ['critical-care-universe/admin/index.html', 'the admin dashboard: it has its own sign-in and admin check'],
  ['critical-care-universe/legal/delete-account.html', 'legal page, public'],
  ['critical-care-universe/legal/privacy.html', 'legal page, public'],
  ['critical-care-universe/legal/subscription.html', 'legal page, public'],
  ['critical-care-universe/legal/support.html', 'legal page, public'],
]);
const pages = execFileSync('git', ['ls-files', '-z', '*.html'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean)
  .filter((f) => !/^(tests|supabase|\.github)\//.test(f));

test('every app page loads the access check, and its path reaches guard.js', () => {
  const missing = [], broken = [];
  for (const f of pages) {
    if (NO_GUARD.has(f)) continue;
    const t = readFileSync(join(ROOT, f), 'utf8');
    const m = t.match(/<script[^>]*\ssrc="([^"]*auth\/guard\.js[^"]*)"/i);
    if (!m) { missing.push(f); continue; }
    const target = resolve(dirname(join(ROOT, f)), m[1].split('?')[0]);
    if (target !== GUARD) broken.push(`${f} -> ${relative(ROOT, target)}`);
  }
  assert.deepEqual(missing, [], 'pages without the access check');
  assert.deepEqual(broken, [], 'pages whose guard path does not reach auth/guard.js');
  assert.ok(existsSync(GUARD));
});

test('the pages left without the check are exactly the listed ones', () => {
  for (const f of NO_GUARD.keys()) assert.ok(pages.includes(f), `${f} is listed but is not a tracked page`);
});

test('the Home screen\'s MCQs button opens the MCQ tab, and the ICU door opens the Human Atlas, which counts the trial clock', () => {
  const home = readFileSync(join(ROOT, 'critical-care-universe/home/home.js'), 'utf8');
  assert.match(home, /name: "MCQs"[^\n]*href: R \+ "index\.html\?tab=test"/);
  assert.match(home, /id: "icu"[^\n]*href: R \+ "index\.html\?open=1/);
  const atlas = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert.match(atlas, /<head>\s*<script src="critical-care-universe\/auth\/guard\.js"><\/script>/);
});
