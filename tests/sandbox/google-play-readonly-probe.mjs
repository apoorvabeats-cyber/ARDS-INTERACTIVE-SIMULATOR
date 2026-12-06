// Google Play READ-ONLY probe: reads one licence-tester purchase and its orders, and checks the response shapes our code relies on. Never refunds, revokes, acknowledges or changes anything.
//   GOOGLE_SERVICE_ACCOUNT_JSON='{...}' GOOGLE_PACKAGE_NAME=com.your.app GOOGLE_PROBE_PURCHASE_TOKEN=<token of a licence-tester purchase> node tests/sandbox/google-play-readonly-probe.mjs
// Optional: GOOGLE_PROBE_RENEWAL_ORDER_ID=<a renewal order id such as GPA.xxxx-xxxx-xxxx-xxxxx..0>  (Play Console > Order management shows it)
// Credentials come from the environment only and are never printed or written. Output goes to tests/sandbox/out/google-probe.json (git-ignored) with purchase tokens shortened.
import { createSign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mapGoogle, mapGoogleOrder } from '../../supabase/functions/_shared/stores.mjs';
const sa = (() => { try { return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || ''); } catch { return null; } })(), pkg = process.env.GOOGLE_PACKAGE_NAME, token = process.env.GOOGLE_PROBE_PURCHASE_TOKEN;
if (!sa?.client_email || !sa?.private_key || !pkg || !token) { console.log('SKIPPED  set GOOGLE_SERVICE_ACCOUNT_JSON, GOOGLE_PACKAGE_NAME and GOOGLE_PROBE_PURCHASE_TOKEN'); process.exit(2); }
const b64u = (b) => Buffer.from(b).toString('base64url');
const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })), claim = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3000 }));
const sig = createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key);
const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + b64u(sig) }) });
if (!tr.ok) { console.log('FAIL  could not get an access token (HTTP ' + tr.status + ')'); process.exit(1); }
const at = (await tr.json()).access_token;
const api = async (path) => { const r = await fetch('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + encodeURIComponent(pkg) + path, { headers: { Authorization: 'Bearer ' + at } }); let data = null; try { data = await r.json(); } catch {} return { ok: r.ok, status: r.status, data }; };
let failed = 0; const check = (ok, what, d = '') => { if (!ok) failed++; console.log((ok ? 'PASS  ' : 'FAIL  ') + what + (d ? '  ' + d : '')); };
const short = (t) => String(t).slice(0, 6) + '…' + String(t).slice(-4), out = {};

const s = await api('/purchases/subscriptionsv2/tokens/' + encodeURIComponent(token)); out.subscription = s;
check(s.ok, 'subscriptionsv2.get answers', 'HTTP ' + s.status + (s.ok ? '' : ' ' + JSON.stringify(s.data?.error?.message)));
if (s.ok) {
  const line = (s.data.lineItems || [])[0] || {};
  check(typeof s.data.subscriptionState === 'string' && s.data.subscriptionState.startsWith('SUBSCRIPTION_STATE_'), 'subscriptionState is a SUBSCRIPTION_STATE_* value', s.data.subscriptionState);
  check(!!line.productId && !!line.expiryTime, 'lineItems[0] has productId and expiryTime', line.productId + ' ' + line.expiryTime);
  check(!!line.latestSuccessfulOrderId, 'lineItems[0].latestSuccessfulOrderId is present (this is the order our code prices)', line.latestSuccessfulOrderId);
  const m = mapGoogle(s.data, { productId: line.productId }); check(m.type !== 'ignore', 'mapGoogle() maps this purchase', 'type=' + m.type + ' orderId=' + m.orderId + ' testPurchase=' + m.testPurchase);
  const ids = [line.latestSuccessfulOrderId, process.env.GOOGLE_PROBE_RENEWAL_ORDER_ID].filter(Boolean);
  for (const oid of [...new Set(ids)]) {
    const o = await api('/orders/' + encodeURIComponent(oid)); out['order ' + oid] = o;
    check(o.ok, 'orders.get answers for ' + oid, 'HTTP ' + o.status + (o.ok ? '' : ' ' + JSON.stringify(o.data?.error?.message)));
    if (o.ok) {
      const g = mapGoogleOrder(o.data, { token, orderId: oid });
      check(g.ok, 'the order carries this purchase token and its own id (mapGoogleOrder ok)', g.reason ?? ('token ' + short(token)));
      check(g.ok && g.priceOk, 'total is a valid Money (currencyCode, units, nanos) -> micros', g.ok ? `state=${g.state} ${g.currency} micros=${g.priceMicros}` : '');
      check(g.ok && g.createdMs !== null, 'createTime is present', g.createdMs ? new Date(g.createdMs).toISOString() : '');
      console.log('INFO  ' + (/\.\.\d+$/.test(oid) ? 'renewal-shaped order id (..N)' : 'signup-shaped order id') + ': ' + oid);
    }
  }
  if (!process.env.GOOGLE_PROBE_RENEWAL_ORDER_ID) console.log('NOTE  no GOOGLE_PROBE_RENEWAL_ORDER_ID given: pass a renewal order id (…..0) to verify renewal retrieval');
}
mkdirSync(new URL('./out/', import.meta.url), { recursive: true });
writeFileSync(new URL('./out/google-probe.json', import.meta.url), JSON.stringify(out, null, 2).split(token).join(short(token)));
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed'); process.exit(failed ? 1 : 0);
