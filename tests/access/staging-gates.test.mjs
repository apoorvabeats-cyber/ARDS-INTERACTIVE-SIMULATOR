// The staging safety gates: every one of the ten must be able to FAIL, a "staging"-looking name proves nothing, and nothing secret is ever printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGates, offlineGates } from '../sandbox/staging-gates.mjs';

const STG = 'stagingprojectabcdef', PRD = 'productionprojectabc';
const good = () => ({
  STAGING_PROJECT_REF: STG, PRODUCTION_PROJECT_REF: PRD, CCU_STAGING_CONFIRMED_REF: STG, CCU_STAGING_CONFIRMED_BY: 'A. Tester', SUPABASE_URL: `https://${STG}.supabase.co`, SUPABASE_SERVICE_ROLE_KEY: 'service-role-SECRET-VALUE-1',
  RAZORPAY_KEY_ID: 'rzp_test_AAAA', RAZORPAY_KEY_SECRET: 'rzp-secret-SECRET-VALUE-2', RAZORPAY_WEBHOOK_SECRET: 'whsec-SECRET-VALUE-3', RAZORPAY_PLAN_ID: 'plan_TEST',
  CCU_STAGING_WEBHOOK_URLS: `https://${STG}.supabase.co/functions/v1/payment-webhook,https://${STG}.supabase.co/functions/v1/apple-notifications`,
  CCU_GOOGLE_LICENSE_TESTER_CONFIRMED: 'yes', GOOGLE_PACKAGE_NAME: 'com.ccu.app', CCU_STAGING_MAIL: 'disabled', CCU_STAGING_TEST_EMAIL_DOMAIN: 'ccu-staging.example',
});
/** A fake staging database. */
const db = (o = {}) => async (url, init) => {
  const u = new URL(url), p = u.pathname; const body = init.body ? JSON.parse(init.body) : {};
  const send = (x, status = 200) => new Response(JSON.stringify(x), { status });
  if (p.endsWith('/rpc/ccu_store_mode')) return send(o.mode ?? 'staging');
  if (p.endsWith('/rpc/ccu_store_env_allowed')) return send((o.allowed ?? ((e) => e === 'Sandbox' || e === 'Test'))(body.p_env));
  if (p.endsWith('/rest/v1/beta_access')) return send(o.users ?? [{ email: 'a@ccu-staging.example' }, { email: 'b@ccu-staging.example' }]);
  return send({}, 404);
};
const failed = (r) => r.results.filter((x) => !x.ok).map((x) => x.id);

test('all ten gates pass for a correctly configured staging project, and only then', async () => {
  const r = await runGates(good(), { fetchFn: db() }); assert.deepEqual(failed(r), []); assert.equal(r.results.length, 10); assert.equal(r.pass, true);
});
test('an offline-only run, or any failed offline gate, is never a clearance and never touches the network', async () => {
  let calls = 0; const f = async () => { calls++; return new Response('{}'); };
  assert.equal((await runGates(good(), { offline: true, fetchFn: f })).pass, false);
  assert.equal((await runGates({ ...good(), RAZORPAY_KEY_ID: 'rzp_live_X' }, { fetchFn: f })).pass, false); assert.equal(calls, 0, 'no external call is made while an offline gate fails');
});
test('gate 1: a name that merely says "staging" proves nothing: same project as production, the production URL, a different project, or no named confirmation all fail', async () => {
  const bad1 = (o) => failed(runGatesSync({ ...good(), ...o })).includes(1);
  assert.ok(bad1({ STAGING_PROJECT_REF: PRD }), 'staging ref equal to production'); assert.ok(bad1({ SUPABASE_URL: `https://${PRD}.supabase.co` }), 'URL is the production project');
  assert.ok(bad1({ SUPABASE_URL: 'https://staging-ccu.supabase.co' }), 'a URL that only SAYS staging'); assert.ok(bad1({ SUPABASE_URL: 'https://staging.example.com' }));
  assert.ok(bad1({ CCU_STAGING_CONFIRMED_BY: '' }), 'no named person'); assert.ok(bad1({ CCU_STAGING_CONFIRMED_REF: PRD }), 'confirmation names another project'); assert.ok(bad1({ STAGING_PROJECT_REF: '' }));
});
function runGatesSync(env) { return { results: offlineGates(env) }; }
test('gate 2/4/5/6/7/9: each can fail', () => {
  assert.ok(failed(runGatesSync({ ...good(), SUPABASE_URL: 'http://' + STG + '.supabase.co' })).includes(2), 'http, not https');
  assert.ok(failed(runGatesSync({ ...good(), RAZORPAY_KEY_ID: 'rzp_live_ABC' })).includes(4), 'live key'); assert.ok(failed(runGatesSync({ ...good(), RAZORPAY_WEBHOOK_SECRET: '' })).includes(4)); assert.ok(failed(runGatesSync({ ...good(), RAZORPAY_PLAN_ID: '' })).includes(4));
  assert.ok(failed(runGatesSync({ ...good(), CCU_STAGING_WEBHOOK_URLS: `https://${PRD}.supabase.co/functions/v1/payment-webhook` })).includes(5), 'production webhook'); assert.ok(failed(runGatesSync({ ...good(), CCU_STAGING_WEBHOOK_URLS: '' })).includes(5));
  assert.ok(failed(runGatesSync({ ...good(), APPLE_ENVIRONMENTS: 'Production' })).includes(6)); assert.ok(failed(runGatesSync({ ...good(), APPLE_ENVIRONMENTS: 'Sandbox,Production' })).includes(6)); assert.ok(!failed(runGatesSync({ ...good(), APPLE_ENVIRONMENTS: 'Sandbox' })).includes(6));
  assert.ok(failed(runGatesSync({ ...good(), CCU_GOOGLE_LICENSE_TESTER_CONFIRMED: '' })).includes(7));
  assert.ok(failed(runGatesSync({ ...good(), CCU_STAGING_MAIL: '' })).includes(9)); assert.ok(failed(runGatesSync({ ...good(), BREVO_API_KEY: 'x' })).includes(9), 'disabled but a mail key present'); assert.ok(failed(runGatesSync({ ...good(), CCU_STAGING_MAIL: 'sink' })).includes(9), 'sink without a mail account');
});
test('online gates 3, 8, 10: a production-mode database, wrong environment rules, or a customer-looking account each stop the run', async () => {
  assert.deepEqual(failed(await runGates(good(), { fetchFn: db({ mode: 'production' }) })), [3]);
  assert.deepEqual(failed(await runGates(good(), { fetchFn: db({ allowed: (e) => e === 'Production' }) })), [8]);
  assert.deepEqual(failed(await runGates(good(), { fetchFn: db({ users: [{ email: 'real.customer@gmail.com' }, { email: 'a@ccu-staging.example' }] }) })), [10]);
  assert.deepEqual(failed(await runGates(good(), { fetchFn: async () => { throw new Error('down'); } })), [3, 8, 10], 'an unreachable database is a failure, not a pass');
  assert.ok(failed(await runGates({ ...good(), SUPABASE_SERVICE_ROLE_KEY: '' })).includes(3));
});
test('output never contains a secret, a key, a URL path secret or an e-mail address, pass or fail', async () => {
  const e = good(), outs = [await runGates(e, { fetchFn: db() }), await runGates(e, { fetchFn: db({ mode: 'production', users: [{ email: 'real.customer@gmail.com' }] }) }), await runGates({ ...e, RAZORPAY_KEY_ID: 'rzp_live_ZZZ' })];
  const text = JSON.stringify(outs);
  for (const s of ['SECRET-VALUE', 'real.customer', 'rzp_live_ZZZ', 'rzp_test_AAAA', 'A. Tester']) assert.ok(!text.includes(s), s);
  assert.ok(!/@[a-z-]+\.example/.test(text), 'no e-mail address');
});
