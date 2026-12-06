// Logs must not carry e-mail addresses, tokens or provider payloads. Static scan of every Edge Function source plus unit tests of the redaction helpers.
// (The admin functions are also EXECUTED and their logs and audit rows checked in tests/runtime/bundle-exec.test.mjs.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubLog, errorCategory } from '../../supabase/functions/_shared/logsafe.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url)), FN = join(ROOT, 'supabase/functions');
const walk = (d, ok) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p, ok) : ok(p) ? [p] : []; });
const sources = walk(FN, (p) => /\.(ts|mjs)$/.test(p) && !p.endsWith('.test.mjs'));

test('every logging call in every Edge Function is free of e-mail, token and payload references', () => {
  let calls = 0;
  for (const f of sources) {
    const s = readFileSync(f, 'utf8');
    for (const m of s.matchAll(/console\.(?:log|warn|error|info|debug)\(([\s\S]*?)\);/g)) {
      calls++; const args = m[1].replace(/fn_error|store_read_failed|gateway_read_failed/g, '');
      assert.ok(!/\bemail\b|\.email|ADMINS|from_email|mail_from/i.test(args), relative(ROOT, f) + ' logs an e-mail reference: ' + m[0].slice(0, 120));
      assert.ok(!/\b(token|authorization|payload|body|raw|secret|private)\b/i.test(args), relative(ROOT, f) + ' logs a sensitive reference: ' + m[0].slice(0, 120));
    }
    // free-text errors reach a log only through scrubLog
    for (const m of s.matchAll(/fn_error:\s*([^}]*)\}/g)) assert.match(m[1], /scrubLog\(/, relative(ROOT, f) + ': fn_error must be scrubbed');
  }
  assert.ok(calls >= 5, 'the scan found the logging calls (' + calls + ')');
});

test('admin-beta: no log line mentions the target\'s address, and every action logs ids, result and a category', () => {
  const s = readFileSync(join(FN, 'admin-beta/index.ts'), 'utf8');
  assert.equal([...s.matchAll(/console\./g)].length, 1, 'one logging function, nothing else prints');
  for (const m of s.matchAll(/logEvent\(\{([^}]*)\}/g)) assert.ok(!/email/i.test(m[1]), 'logEvent mentions e-mail: ' + m[1]);
  assert.ok(!/target:\s*data\.email/.test(s));
  assert.match(s, /access_audit_log/, 'a database audit row is written');
});

test('scrubLog removes e-mail addresses, bearer tokens, purchase tokens, token/signature query values and long opaque strings', () => {
  const tok = 'ya29.' + 'A'.repeat(60), purchase = 'kcobpngjdmeallbbghonoeoc.AO-J1Oz' + 'x'.repeat(30);
  const dirty = `duplicate key value violates unique constraint: Key (email)=(jane.doe+beta@example.co.in) already exists; for url (https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.ccu.app/purchases/subscriptionsv2/tokens/${purchase}) Authorization: Bearer ${tok} ?id_token=eyJabc.def.ghi&x=1 signature=deadbeef password=hunter2`;
  const clean = scrubLog(dirty);
  for (const secret of ['jane.doe', 'example.co.in', tok, purchase, 'eyJabc.def.ghi', 'deadbeef', 'hunter2']) assert.ok(!clean.includes(secret), secret.slice(0, 10) + ' survived: ' + clean);
  assert.ok(clean.includes('<email>') && clean.includes('com.ccu.app'), clean);
  assert.equal(scrubLog('gateway_read_failed:payment:timeout'), 'gateway_read_failed:payment:timeout');
  assert.ok(scrubLog('x '.repeat(500)).length <= 300); assert.equal(scrubLog(undefined), '');
});

test('errorCategory keeps only the database error CODE: the message and detail (which quote the row) are dropped', () => {
  assert.equal(errorCategory({ code: '23505', message: 'duplicate key ... (a@b.co)', details: 'Key (email)=(a@b.co)' }), 'db:23505');
  assert.equal(errorCategory({ code: 'PGRST116', message: 'x' }), 'api:PGRST116');
  assert.equal(errorCategory(new Error('boom a@b.co')), 'error'); assert.equal(errorCategory(null), 'error');
});
