import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, stopServer } from './harness.mjs';
after(stopServer);
test('the real migrations apply and the core function runs', async () => {
  const db = await freshDb(); const u = await db.user();
  const r = await db.rpc('ccu_settle_payment', { p_user: u, p_gateway: 'razorpay', p_payment_id: 'pay_1', p_order_ref: 'order_1', p_amount: 58000, p_method: 'upi', p_kind: 'order', p_key_mode: 'live' });
  assert.equal(r.status, 'applied');
  console.log(JSON.stringify(r));
  await db.close();
});
