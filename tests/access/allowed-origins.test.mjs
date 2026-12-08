// The allowed-origins list is read from ALLOWED_ORIGINS plus ALLOWED_ORIGINS_2/3/4, so two sites can be
// allowed at once without a fragile comma-joined value. Checks the real source lines, not a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const line = (src) => src.split('\n').find((l) => l.startsWith('const ORIGINS = '));
const evalOrigins = (src, secrets) => {
  const expr = line(src).replace(/^const ORIGINS = /, '').replace(/;\s*\/\/.*$|;\s*$/, '');
  const Deno = { env: { get: (k) => secrets[k] } };
  const env = (k) => secrets[k] ?? '';
  return new Function('Deno', 'env', 'return ' + expr)(Deno, env);
};
const SOURCES = ['supabase/functions/_shared/server.ts', 'supabase/functions/admin-beta/index.ts', 'supabase/functions/delete-account/index.ts'];

for (const f of SOURCES) test('origins list: ' + f, () => {
  const src = readFileSync(f, 'utf8');
  assert.deepEqual(evalOrigins(src, { ALLOWED_ORIGINS: 'https://a.example' }), ['https://a.example']);
  assert.deepEqual(evalOrigins(src, { ALLOWED_ORIGINS: 'https://a.example/', ALLOWED_ORIGINS_2: ' https://b.example/ ' }), ['https://a.example', 'https://b.example']);
  assert.deepEqual(evalOrigins(src, { ALLOWED_ORIGINS: 'https://a.example, https://b.example', ALLOWED_ORIGINS_3: 'https://c.example', ALLOWED_ORIGINS_4: 'https://d.example' }), ['https://a.example', 'https://b.example', 'https://c.example', 'https://d.example']);
  assert.deepEqual(evalOrigins(src, { ALLOWED_ORIGINS: 'https://a.example;https://b.example\nhttps://c.example' }), ['https://a.example', 'https://b.example', 'https://c.example']);
  assert.deepEqual(evalOrigins(src, {}), [], 'nothing set means nothing allowed (fail closed)');
  assert.deepEqual(evalOrigins(src, { ALLOWED_ORIGINS_5: 'https://x.example' }), [], 'only the four named secrets are read');
});

test('every generated bundle uses the new origins line', () => {
  for (const f of readdirSync('supabase/functions-bundled').filter((n) => n.endsWith('.ts'))) {
    const src = readFileSync('supabase/functions-bundled/' + f, 'utf8');
    if (!/const ORIGINS = /.test(src)) continue;
    assert.ok(src.includes('ALLOWED_ORIGINS_2'), f + ' still has the old single-secret origins line');
  }
});
