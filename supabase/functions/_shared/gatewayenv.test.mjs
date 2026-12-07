// Unit tests (no database, no network) for the test/live gate: key mode derivation and the checker/guard behaviour. The database side is tested in tests/db/razorpay-environment.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { razorpayKeyMode, gatewayEnvChecker, guardedProvider, gatewayEnvRefusal, GatewayEnvError } from './gatewayenv.mjs';

test('the key mode comes from the key itself: exactly rzp_live_ or rzp_test_, nothing else', () => {
  assert.equal(razorpayKeyMode('rzp_live_AbCdEf123456'), 'live');
  assert.equal(razorpayKeyMode('rzp_test_AbCdEf123456'), 'test');
  for (const bad of [undefined, null, '', 'rzp_live_', 'rzp_live_x', 'rzp_prod_AbCdEf123456', 'RZP_LIVE_AbCdEf123456', ' rzp_live_AbCdEf123456', 'rzp_live_AbCd EF123456', 'rzp_live_AbCdEf123456\n', 'xrzp_test_AbCdEf123456', 'live', 'test', 12345]) assert.equal(razorpayKeyMode(bad), null, JSON.stringify(bad));
});

const dbSays = (answer) => { const calls = []; const rpc = async (name, args) => { calls.push([name, args]); if (answer instanceof Error) throw answer; return answer; }; rpc.calls = calls; return rpc; };

test('the checker passes only when the DATABASE confirms the same mode; every other outcome is a refusal', async () => {
  const good = { ok: true, key_mode: 'live', expected: 'live', store_mode: 'production', environment: 'Production' };
  assert.deepEqual(await gatewayEnvChecker(dbSays(good), () => 'live')('t'), { ok: true, keyMode: 'live', environment: 'Production' });
  assert.deepEqual(await gatewayEnvChecker(dbSays({ ...good, key_mode: 'test', environment: 'Test' }), 'test')(), { ok: true, keyMode: 'test', environment: 'Test' });
  const refused = (c) => c.ok === false;
  assert.equal(refused(await gatewayEnvChecker(dbSays({ ok: false, error: 'gateway_environment_mismatch' }), 'test')()), true);
  assert.equal((await gatewayEnvChecker(dbSays({ ok: false, error: 'gateway_environment_mismatch' }), 'test')()).error, 'gateway_environment_mismatch');
  assert.equal((await gatewayEnvChecker(dbSays(new Error('db down')), 'live')()).error, 'gateway_environment_unverified', 'a database error is a refusal, never an allow');
  for (const odd of [null, undefined, {}, { ok: 'true' }, { ok: true }, { ok: true, key_mode: 'test', environment: 'Production' }, { ok: true, key_mode: 'live', environment: 'Sandbox' }, 'ok']) {
    assert.equal((await gatewayEnvChecker(dbSays(odd), 'live')()).ok, false, JSON.stringify(odd));
  }
  assert.equal((await gatewayEnvChecker(dbSays({ ok: false, error: 'something else' }), 'live')()).error, 'gateway_environment_unverified', 'an unexpected error text never leaks through');
});

test('an unknown key mode is refused WITHOUT asking the database or the provider', async () => {
  for (const bad of [null, undefined, '', 'sandbox', 'LIVE']) {
    const rpc = dbSays({ ok: true, key_mode: 'live', environment: 'Production' });
    assert.deepEqual(await gatewayEnvChecker(rpc, () => bad)(), { ok: false, error: 'gateway_environment_unknown' });
    assert.equal(rpc.calls.length, 0);
  }
});

test('the guarded provider never forwards a call that the gate refused, and forwards allowed calls unchanged', async () => {
  const seen = []; const inner = { get: async (p) => { seen.push(['GET', p]); return { ok: true, status: 200, data: { p } }; }, post: async (p, b) => { seen.push(['POST', p, b]); return { ok: true, status: 200, data: {} }; } };
  const open = guardedProvider(inner, async () => ({ ok: true, keyMode: 'live', environment: 'Production' }));
  assert.deepEqual((await open.get('/payments/pay_1')).data, { p: '/payments/pay_1' }); await open.post('/orders', { amount: 1 });
  assert.deepEqual(seen, [['GET', '/payments/pay_1'], ['POST', '/orders', { amount: 1 }]]);
  seen.length = 0;
  const shut = guardedProvider(inner, async () => ({ ok: false, error: 'gateway_environment_mismatch' }));
  const a = await shut.get('/payments/pay_1'), b = await shut.post('/orders', { amount: 1 });
  for (const r of [a, b]) assert.deepEqual([r.ok, r.status, r.kind, r.retryable, r.data.error], [false, 503, 'environment_mismatch', false, 'gateway_environment_mismatch']);
  assert.equal(seen.length, 0);
});

test('refusals carry only a fixed error code (no key, no mode, no project)', () => {
  assert.deepEqual(gatewayEnvRefusal({ ok: false, error: 'gateway_environment_mismatch' }), { status: 503, body: { error: 'gateway_environment_mismatch' } });
  const e = new GatewayEnvError('gateway_environment_unknown'); assert.deepEqual([e.status, e.code, e.retryable, e.message], [503, 'gateway_environment_unknown', false, 'gateway_environment_unknown']);
});
