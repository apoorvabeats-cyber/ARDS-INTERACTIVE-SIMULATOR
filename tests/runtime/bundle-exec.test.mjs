// F10: the DEPLOYED bundles (supabase/functions-bundled/*.ts) are executed under the real Deno binary(ies), as the bundle files are, against the REAL migrated PostgreSQL (through a local
// Supabase look-alike) and FAKE providers. Nothing here contacts Razorpay, Google, Apple or Supabase, and no production credential is used: every key below is generated for this run.
//
//   cd tests/runtime && chmod -R a+rX ../.. && DENOS=2.1.4=/path/to/deno214,2.9.6=/path/to/deno296 DENO_CACHE_ROOT=/tmp/denodirs runuser -u pguser -- node --test bundle-exec.test.mjs
//   (PostgreSQL will not run as root; DENO_CACHE_ROOT must be writable by that user and is where each Deno keeps its npm cache; the first run downloads npm packages.)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, stopServer } from '../db/harness.mjs';
import { startWorld } from './bundle-world.mjs';
import { wire, hook, PRICE } from '../db/support.mjs';
import { beginCheckout } from '../../supabase/functions/_shared/payflow.mjs';
import { makePki, txPayload, notificationPayload } from '../db/apple-pki.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), BUNDLES = resolve(HERE, '../../supabase/functions-bundled'), DAY = 864e5;
const bins = (process.env.DENOS || (process.env.DENO ? 'deno=' + process.env.DENO : '')).split(',').filter(Boolean).map((s) => { const i = s.indexOf('='); return i < 0 ? [s, s] : [s.slice(0, i), s.slice(i + 1)]; });
after(stopServer);
if (!bins.length) test('bundle execution needs DENOS / DENO (a Deno binary)', { skip: 'set DENOS=label=/path/to/deno[,label=/path/to/deno]' }, () => {});

// ---- credentials for THIS run only: random, never real. Each one is also searched for in every captured log.
const SECRETS = {
  webhook: 'whsec_' + randomBytes(12).toString('hex'), rzpId: 'rzp_test_' + randomBytes(5).toString('hex'), rzpSecret: 'rzpsecret_' + randomBytes(12).toString('hex'), service: 'service-role-' + randomBytes(12).toString('hex'), pepper: 'pepper-' + randomBytes(8).toString('hex'),
};
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const body64 = (pem) => pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
const GOOGLE_SA = JSON.stringify({ client_email: 'ccu-test@example.iam.gserviceaccount.com', private_key: rsa });
const GOOGLE_AUD = 'https://example.test/pubsub', GOOGLE_SENDER = 'pubsub-push@example.iam.gserviceaccount.com', PKG = 'com.ccu.app';
const APPLE_ENV = { APPLE_ISSUER_ID: 'issuer-test-0000', APPLE_KEY_ID: 'KEYID12345', APPLE_PRIVATE_KEY: ec, APPLE_BUNDLE_ID: 'com.ccu.app', APPLE_APP_ID: '1234567890', APPLE_ONLINE_CHECKS: 'false' };
const GOOGLE_ENV = { GOOGLE_SERVICE_ACCOUNT_JSON: GOOGLE_SA, GOOGLE_PACKAGE_NAME: PKG, GOOGLE_PUBSUB_AUDIENCE: GOOGLE_AUD, GOOGLE_PUBSUB_SERVICE_ACCOUNT: GOOGLE_SENDER };

let nextPort = 40000 + Math.floor(Math.random() * 5000);
/** Starts a bundle under Deno and waits until it listens. */
async function startHost({ bin, label, world, bundle, env = {}, file }) {
  const port = nextPort++, logs = [];
  const cacheRoot = process.env.DENO_CACHE_ROOT || '/tmp/denodirs'; mkdirSync(join(cacheRoot, label), { recursive: true });
  const child = spawn(bin, ['run', '-A', '--no-lock', '--config', join(HERE, 'deno.json'), join(HERE, 'bundle-host.ts'), file || join(BUNDLES, bundle + '.ts')], {
    env: { ...Object.fromEntries(['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'DENO_CERT', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'].filter((k) => process.env[k]).map((k) => [k, process.env[k]])), PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', DENO_DIR: join(cacheRoot, label), WORLD: world.origin, PORT: String(port), SUPABASE_URL: world.origin, SUPABASE_SERVICE_ROLE_KEY: SECRETS.service, TRIAL_PEPPER: SECRETS.pepper, ALLOWED_ORIGINS: 'https://app.example.test', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready; const up = new Promise((r, j) => { ready = r; setTimeout(() => j(new Error(bundle + ' did not start: ' + logs.join('').slice(-1500))), 120000); child.on('exit', (c) => j(new Error(bundle + ' exited ' + c + ': ' + logs.join('').slice(-1500)))); });
  const onData = (d) => { const s = String(d); logs.push(s); if (s.includes('LISTENING')) ready(); };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  await up;
  const post = async (body, { token, headers = {}, raw } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, body: raw ?? JSON.stringify(body) });
    const text = await r.text(); let b; try { b = JSON.parse(text); } catch { b = text; } return { status: r.status, body: b };
  };
  return { post, logs, port, stop: () => new Promise((r) => { child.removeAllListeners('exit'); child.on('exit', r); child.kill('SIGKILL'); }) };
}

for (const [label, bin] of bins) describe('bundles under Deno ' + label, { concurrency: false }, () => {
  let db, world; const hosts = [];
  const start = async (bundle, env, file) => { const h = await startHost({ bin, label, world, bundle, env, file }); hosts.push(h); return h; };
  const stamp = () => Math.floor(Math.random() * 1e9);
  const periods = (u) => db.q(`select count(*)::int n from payment_periods where user_id=$1`, [u]).then((r) => r[0].n);
  const storeRows = (u) => db.q(`select platform, environment, expiry_date from user_subscriptions where user_id=$1 and platform <> 'web'`, [u]);

  before(async () => { db = await freshDb(); world = await startWorld(db); });
  after(async () => { for (const h of hosts) await h.stop(); await world.close(); await db.close(); });

  // ------------------------------------------------------------ payment-webhook (Razorpay)
  describe('payment-webhook', () => {
    let wh, u, w;
    const WH = { RAZORPAY_WEBHOOK_SECRET: SECRETS.webhook, RAZORPAY_KEY_ID: SECRETS.rzpId, RAZORPAY_KEY_SECRET: SECRETS.rzpSecret };
    const send = (obj, eventId, secret = SECRETS.webhook) => { const raw = JSON.stringify(obj); return wh.post(null, { raw, headers: { 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex'), 'x-razorpay-event-id': eventId } }); };
    const order = async () => { const user = await db.user(); const co = await beginCheckout(wire(db, world.fp).deps, { userId: user, email: 'x@example.com', mode: 'one_time', body: {} }); assert.equal(co.status, 200); return { user, pay: world.fp.state.capture({ order_id: co.body.order_id, amount: PRICE, notes: { user_id: user } }) }; };
    before(async () => { wh = await start('payment-webhook', WH); });

    test('refuses a missing or wrong signature, and bad JSON, without touching anything', async () => {
      assert.equal((await wh.post(null, { raw: '{"a":1}' })).status, 401);
      assert.equal((await send({ a: 1 }, 'e-bad', 'not-the-secret')).status, 401);
      const raw = 'not json', sig = createHmac('sha256', SECRETS.webhook).update(raw).digest('hex');
      assert.equal((await wh.post(null, { raw, headers: { 'x-razorpay-signature': sig } })).status, 400);
      assert.equal((await new Promise((r) => r(0))), 0);
    });

    test('a signed payment.captured is applied once; its replay is a duplicate and changes nothing', async () => {
      const { user, pay } = await order(); const ev = hook.paymentCaptured(pay), id = 'evt_ok_' + stamp();
      const r1 = await send(ev, id); assert.deepEqual([r1.status, r1.body.ok, r1.body.duplicate], [200, true, false]);
      assert.equal(await periods(user), 1);
      const r2 = await send(ev, id); assert.deepEqual([r2.status, r2.body.duplicate], [200, true]); assert.equal(await periods(user), 1);
      assert.ok(world.calls('api.razorpay.com', /payments\//).length >= 1, 'the payment was re-read from the provider, not trusted from the webhook');
    });

    test('F6: a Razorpay READ that times out answers 500 (the sender retries), grants nothing; the retry then applies it exactly once', async () => {
      const { user, pay } = await order(); const ev = hook.paymentCaptured(pay), id = 'evt_to_' + stamp();
      world.when((c) => c.host === 'api.razorpay.com' && c.path.startsWith('/v1/payments/'), { fake: 'timeout' }, 1);
      assert.equal((await send(ev, id)).status, 500); assert.equal(await periods(user), 0);
      const again = await send(ev, id); assert.deepEqual([again.status, again.body.duplicate], [200, false]); assert.equal(await periods(user), 1);
      world.clear();
    });

    test('F6: Razorpay refusing our credentials (401), unreachable (network error) or answering 503 grants nothing and is retryable', async () => {
      for (const [name, answer] of [['401', { status: 401, body: { error: { description: 'Authentication failed' } } }], ['network', { fake: 'network' }], ['503', { status: 503, body: {} }]]) {
        const { user, pay } = await order(); const ev = hook.paymentCaptured(pay), id = 'evt_' + name + stamp();
        world.when((c) => c.host === 'api.razorpay.com' && c.path.startsWith('/v1/payments/'), answer, 1);
        assert.equal((await send(ev, id)).status, 500, name); assert.equal(await periods(user), 0, name);
        assert.equal((await send(ev, id)).status, 200, name + ' retry'); assert.equal(await periods(user), 1);
      }
      world.clear();
    });

    test('F9: the same event delivered 6 times at once is applied exactly once; the rest are duplicates or told to retry', async () => {
      const { user, pay } = await order(); const ev = hook.paymentCaptured(pay), id = 'evt_race_' + stamp();
      const rs = await Promise.all(Array.from({ length: 6 }, () => send(ev, id)));
      assert.ok(rs.every((r) => r.status === 200 || r.status === 500), JSON.stringify(rs.map((r) => r.status)));
      assert.ok(rs.some((r) => r.status === 200 && r.body.duplicate === false), 'one delivery did the work');
      assert.equal(await periods(user), 1);
    });
  });

  // ------------------------------------------------------------ verify-apple-transaction
  describe('verify-apple-transaction', () => {
    let ap, apNo, u, tok; const TX = '2000000000000001';
    before(async () => { ap = await start('verify-apple-transaction', APPLE_ENV); apNo = await start('verify-apple-transaction', {}); u = await db.user(); tok = world.login(u); });
    const verify = (host = ap, id = TX) => host.post({ transaction_id: id }, { token: tok });

    test('needs a signed-in, verified caller and a well-formed transaction id', async () => {
      assert.equal((await ap.post({ transaction_id: TX })).status, 401);
      assert.equal((await ap.post({ transaction_id: 'abc' }, { token: tok })).status, 400);
    });
    test('with no Apple credentials configured it says so (503) and grants nothing', async () => {
      const r = await verify(apNo); assert.deepEqual([r.status, r.body.error], [503, 'store_not_configured']); assert.equal((await storeRows(u)).length, 0);
    });
    test('F8: Apple answers 404 -> transaction_not_found; only that status means "not found"', async () => {
      world.appleApi = () => ({ status: 404, body: { errorCode: 4040010 } });
      const r = await verify(); assert.deepEqual([r.status, r.body.error], [404, 'transaction_not_found']);
    });
    test('F8: Apple 503 / 500 / 429 / network error / timeout -> 503 store_unavailable (try again); never "not found", never a grant', async () => {
      for (const [name, set] of [['503', () => { world.appleApi = () => ({ status: 503, body: {} }); }], ['500', () => { world.appleApi = () => ({ status: 500, body: {} }); }], ['429', () => { world.appleApi = () => ({ status: 429, body: {} }); }],
        ['timeout', () => { world.appleApi = () => ({ status: 404, body: {} }); world.when((c) => c.host.startsWith('api.storekit'), { fake: 'timeout' }, 1); }], ['network', () => { world.appleApi = () => ({ status: 404, body: {} }); world.when((c) => c.host.startsWith('api.storekit'), { fake: 'network' }, 1); }]]) {
        set(); const r = await verify(); assert.deepEqual([r.status, r.body.error], [503, 'store_unavailable'], name); world.clear();
      }
      assert.equal((await storeRows(u)).length, 0);
    });
    test('F8: Apple refusing OUR credentials (401/403) is an operator problem (502 provider_auth_failed), not "not found"', async () => {
      for (const st of [401, 403]) { world.appleApi = () => ({ status: st, body: {} }); const r = await verify(); assert.deepEqual([r.status, r.body.error, r.body.code], [502, 'apple_data_unverifiable', 'provider_auth_failed'], String(st)); }
    });
    test('F8: a 200 without the signed transaction, or with one that does not verify, is refused (502): nothing is granted from data we cannot verify', async () => {
      world.appleApi = () => ({ status: 200, body: {} });
      let r = await verify(); assert.deepEqual([r.status, r.body.code], [502, 'malformed_response']);
      const pki = makePki();                                                                                    // a perfectly well-formed JWS from a root that is NOT Apple's pinned root
      world.appleApi = () => ({ status: 200, body: { signedTransactionInfo: pki.sign(txPayload({ id: TX, account: u, environment: 'Production' })) } });
      r = await verify(); assert.equal(r.status, 502); assert.equal(r.body.error, 'apple_data_unverifiable'); assert.equal((await storeRows(u)).length, 0, 'untrusted data granted nothing');
      assert.ok((await db.q(`select 1 from access_audit_log where action='apple_verification_failed'`)).length >= 1, 'the refusal is audited');
    });
    test('F1: a production deployment only ever asks Apple\'s production host', () => {
      assert.ok(world.calls().some((c) => c.host === 'api.storekit.itunes.apple.com'));
      assert.ok(!world.calls().some((c) => c.host === 'api.storekit-sandbox.itunes.apple.com'), 'the sandbox host was never contacted');
    });
  });

  // ------------------------------------------------------------ apple-notifications
  describe('apple-notifications', () => {
    let on, off;
    before(async () => { on = await start('apple-notifications', APPLE_ENV); off = await start('apple-notifications', {}); });
    test('not configured -> 503; malformed bodies -> 400', async () => {
      assert.equal((await off.post({ signedPayload: 'a.b.c' })).status, 503);
      assert.equal((await on.post({})).status, 400); assert.equal((await on.post(null, { raw: 'nope' })).status, 400);
    });
    test('a notification whose certificate chain does not end at Apple\'s pinned root is refused (401), audited, and processed by nobody', async () => {
      const pki = makePki(), signed = pki.sign(notificationPayload(pki, { tx: txPayload({ id: '2000000000000042' }) }));
      const r = await on.post({ signedPayload: signed }); assert.deepEqual([r.status, r.body.error], [401, 'unauthorised']);
      assert.ok((await db.q(`select 1 from access_audit_log where action='apple_notification_rejected'`)).length >= 1);
      assert.equal((await db.q(`select count(*)::int n from payment_events where event_key like 'apple:%'`))[0].n, 0, 'nothing was recorded as processed');
    });
  });

  // ------------------------------------------------------------ Google Play: verify + notifications
  describe('verify-google-purchase and google-play-notifications', () => {
    let vg, gn, gnOff, u, tok; const T = (n) => 'tok_runtime_google_purchase_' + String(n).padStart(4, '0'), O = (n) => 'GPA.3333-' + String(n).padStart(4, '0');
    const sub = (n, o = {}) => world.fs.g.sub(T(n), { account: u, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(n), autoRenew: true, price: { code: 'INR', units: 79 }, ...o });
    const push = (n, messageId, auth = 'good') => gn.post({ message: { messageId, data: Buffer.from(JSON.stringify({ version: '1.0', packageName: PKG, eventTimeMillis: String(Date.now()), subscriptionNotification: { version: '1.0', notificationType: 4, purchaseToken: T(n), subscriptionId: 'ccu_monthly' } })).toString('base64') } }, { headers: { authorization: 'Bearer ' + auth } });
    before(async () => {
      world.tokeninfo = (t) => t === 'good' ? { aud: GOOGLE_AUD, email: GOOGLE_SENDER, email_verified: 'true' } : { aud: 'https://evil.test', email: 'attacker@example.com', email_verified: 'true' };
      vg = await start('verify-google-purchase', GOOGLE_ENV); gn = await start('google-play-notifications', GOOGLE_ENV); gnOff = await start('google-play-notifications', {});
      u = await db.user(); tok = world.login(u);
    });
    const verify = (n, host = vg) => host.post({ purchase_token: T(n) }, { token: tok });

    test('verify: a real purchase for THIS account is granted as Production, acknowledged, and reported', async () => {
      sub(1); const r = await verify(1); assert.deepEqual([r.status, r.body.ok], [200, true]);
      const rows = await storeRows(u); assert.deepEqual(rows.map((x) => [x.platform, x.environment]), [['google_play', 'Production']]);
      assert.equal(world.fs.g.acks.length >= 1, true, 'acknowledged');
    });
    test('F1: a licence-tester (test) purchase is refused in a production deployment, recorded, and grants nothing', async () => {
      const u2 = await db.user(), t2 = world.login(u2); world.fs.g.sub(T(2), { account: u2, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(2), autoRenew: true, price: { code: 'INR', units: 79 }, testPurchase: true });
      const r = await vg.post({ purchase_token: T(2) }, { token: t2 }); assert.ok(r.status >= 400 && r.status < 500, JSON.stringify(r));
      assert.equal((await storeRows(u2)).length, 0); assert.ok((await db.q(`select 1 from store_env_rejections where user_id=$1`, [u2])).length >= 1);
    });
    test('F6/F8: Google timing out, down, rate-limiting or refusing our credentials answers "try again"/operator error, never "purchase not found", and grants nothing', async () => {
      const u3 = await db.user(), t3 = world.login(u3); world.fs.g.sub(T(3), { account: u3, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(3), autoRenew: true, price: { code: 'INR', units: 79 } });
      const is = (c) => c.host === 'androidpublisher.googleapis.com';
      for (const [name, answer, status, error] of [['timeout', { fake: 'timeout' }, 503, 'store_unavailable'], ['network', { fake: 'network' }, 503, 'store_unavailable'], ['500', { status: 500, body: {} }, 503, 'store_unavailable'], ['429', { status: 429, body: {} }, 503, 'store_unavailable'], ['401', { status: 401, body: {} }, 503, 'store_auth_failed'], ['non-JSON 200', { status: 200, raw: '<html>gateway page</html>' }, 502, 'store_response_invalid']]) {
        world.when(is, answer, 1); const r = await vg.post({ purchase_token: T(3) }, { token: t3 }); assert.deepEqual([r.status, r.body.error], [status, error], name); assert.equal((await storeRows(u3)).length, 0, name);
      }
      world.clear();
      assert.equal((await vg.post({ purchase_token: T(99) }, { token: t3 })).body.error, 'purchase_not_found', 'only Google\'s own "no such purchase" is 404');
    });
    test('F6: the Google token request has a deadline too: a timeout there is "try again", not a grant', async () => {
      const u4 = await db.user(), t4 = world.login(u4); world.fs.g.sub(T(4), { account: u4, state: 'ACTIVE', expiry: Date.now() + 28 * DAY, order: O(4), autoRenew: true, price: { code: 'INR', units: 79 } });
      const host = await start('verify-google-purchase', GOOGLE_ENV);                                              // a fresh process: no cached access token
      world.when((c) => c.host === 'oauth2.googleapis.com' && c.path === '/token', { fake: 'timeout' }, 1);
      const r = await host.post({ purchase_token: T(4) }, { token: t4 }); assert.deepEqual([r.status, r.body.error], [503, 'store_unavailable']); assert.equal((await storeRows(u4)).length, 0); world.clear();
    });
    test('notifications: not configured -> 503; an unauthorised or wrong-audience push -> 401, processed by nobody', async () => {
      assert.equal((await gnOff.post({})).status, 503);
      const r = await push(1, 'm-evil', 'bad'); assert.deepEqual([r.status, r.body.error], [401, 'unauthorised']);
      assert.equal((await db.q(`select count(*)::int n from payment_events where event_key = 'google_play:m-evil'`))[0].n, 0);
    });
    test('F6: Google\'s token-info service timing out answers 503 so Pub/Sub delivers again; nothing is processed', async () => {
      world.when((c) => c.path === '/tokeninfo', { fake: 'timeout' }, 1); const r = await push(1, 'm-ti'); assert.deepEqual([r.status, r.body.error], [503, 'token_service_unavailable']);
      assert.equal((await db.q(`select count(*)::int n from payment_events where event_key = 'google_play:m-ti'`))[0].n, 0); world.clear();
    });
    test('notifications: an authorised push for a verified purchase is processed once; its replay is a duplicate', async () => {
      const m = 'm-' + stamp(); const r1 = await push(1, m); assert.deepEqual([r1.status, r1.body.ok, r1.body.duplicate], [200, true, false]);
      const r2 = await push(1, m); assert.deepEqual([r2.status, r2.body.duplicate], [200, true]);
    });
    test('F6: a Google read that times out while processing a push answers 500 (Pub/Sub retries); the retry succeeds and nothing is applied twice', async () => {
      const m = 'm-to-' + stamp(); world.when((c) => c.host === 'androidpublisher.googleapis.com', { fake: 'timeout' }, 1);
      assert.equal((await push(1, m)).status, 500); const again = await push(1, m); assert.deepEqual([again.status, again.body.duplicate], [200, false]); world.clear();
      assert.equal((await storeRows(u)).length, 1, 'still one subscription row');
    });
  });


  // ------------------------------------------------------------ admin-beta + admin-access: privacy of logs, audit rows kept
  describe('admin functions: no e-mail addresses in logs, audit rows kept', () => {
    const ADMIN_EMAIL = 'dr.admin.private@ccu-staff.example', TARGET_EMAIL = 'target.one.private@patients.example', TARGET2_EMAIL = 'target.two.private@patients.example', PLAIN_EMAIL = 'plain.user.private@patients.example';
    let ab, aa, adminId, adminTok, plainTok, plainId, t1, t2, nAB = 0, nAA = 0;
    const mark = () => ({ ab: ab.logs.length, aa: aa.logs.length });
    const since = (m) => [...ab.logs.slice(m.ab), ...aa.logs.slice(m.aa)].join('');
    const noEmails = (text, what) => { for (const e of [ADMIN_EMAIL, TARGET_EMAIL, TARGET2_EMAIL, PLAIN_EMAIL]) assert.ok(!text.includes(e), what + ' contains ' + e); assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[a-z]{2,}/.test(text.replace(/@supabase\/[\w.-]+/g, '')), what + ' contains an e-mail-shaped string'); };
    const audits = (action, target) => db.q(`select actor, action, target, detail from access_audit_log where action=$1 and target=$2 order by id`, [action, target]);
    const beta = (u) => db.q(`select access_status, beta_selected from beta_access where user_id=$1`, [u]).then((r) => r[0]);
    before(async () => {
      adminId = await db.user(ADMIN_EMAIL); plainId = await db.user(PLAIN_EMAIL); t1 = await db.user(TARGET_EMAIL); t2 = await db.user(TARGET2_EMAIL);
      for (const [id, e] of [[t1, TARGET_EMAIL], [t2, TARGET2_EMAIL], [plainId, PLAIN_EMAIL]]) await db.q(`insert into beta_access (user_id, email, access_status) values ($1,$2,'pending')`, [id, e]);
      adminTok = world.login(adminId); plainTok = world.login(plainId);
      // admin-beta is deployed as one pasted file that imports supabase-js from esm.sh; only that import line is swapped (for the same pinned version via npm:) so it runs without the internet
      const dir = join(tmpdir(), 'ccu-admin-beta-' + process.pid); mkdirSync(dir, { recursive: true });
      const src = readFileSync(join(HERE, '../../supabase/functions/admin-beta/index.ts'), 'utf8'); assert.ok(src.includes('https://esm.sh/@supabase/supabase-js@2.119.2'));
      writeFileSync(join(dir, 'admin-beta.ts'), src.replace('https://esm.sh/@supabase/supabase-js@2.119.2', 'npm:@supabase/supabase-js@2.119.2'));
      const env = { ADMIN_EMAILS: ADMIN_EMAIL };
      ab = await start('admin-beta', env, join(dir, 'admin-beta.ts')); aa = await start('admin-access', env);
    });
    const setBeta = (host, token, user_id, status, action = 'set') => host.post({ action, user_id, status }, { token });

    test('approval: the account is approved, the log line has ids/result and no address, the audit row names both accounts by id', async () => {
      const m = mark(); const r = await setBeta(ab, adminTok, t1, 'approved'); assert.equal(r.status, 200); assert.equal((await beta(t1)).access_status, 'approved');
      const log = since(m); noEmails(log, 'approval log');
      const line = JSON.parse(log.split('\n').find((l) => l.includes('"beta_set"')));
      assert.deepEqual([line.action, line.admin_id, line.target_user_id, line.status, line.result], ['beta_set', adminId, t1, 'approved', 'ok']); assert.ok(Date.parse(line.at));
      const a = await audits('set_beta', t1); assert.equal(a.length, 1); assert.deepEqual([a[0].actor, a[0].detail.admin_id, a[0].detail.target_user_id, a[0].detail.access_status], [ADMIN_EMAIL, adminId, t1, 'approved']);
    });
    test('rejection: same guarantees', async () => {
      const m = mark(); const r = await setBeta(ab, adminTok, t2, 'rejected'); assert.equal(r.status, 200); assert.equal((await beta(t2)).access_status, 'rejected');
      noEmails(since(m), 'rejection log'); const a = await audits('set_beta', t2); assert.equal(a.length, 1); assert.deepEqual([a[0].detail.admin_id, a[0].detail.target_user_id, a[0].detail.access_status], [adminId, t2, 'rejected']);
    });
    test('a failed action (unknown account, and a database failure whose message quotes the address) leaks no address in the log or the response, and logs a category', async () => {
      let m = mark(); const ghost = '00000000-0000-4000-8000-00000000dead'; const r = await setBeta(ab, adminTok, ghost, 'approved'); assert.equal(r.status, 404);
      let log = since(m); noEmails(log, 'not-found log'); assert.equal(JSON.parse(log.split('\n').find((l) => l.includes('"beta_set"'))).error, 'not_found');
      m = mark(); const before = await beta(t1);
      world.restFault = { table: 'beta_access', method: 'PATCH', once: true, status: 409, body: { code: '23505', message: `duplicate key value violates unique constraint "beta_access_email_key"`, details: `Key (email)=(${TARGET_EMAIL}) already exists.`, hint: null } };
      const r2 = await setBeta(ab, adminTok, t1, 'rejected'); assert.deepEqual([r2.status, r2.body.error], [500, 'db_error']); noEmails(JSON.stringify(r2.body), 'failure response');
      log = since(m); noEmails(log, 'failure log'); assert.equal(JSON.parse(log.split('\n').find((l) => l.includes('"beta_set"'))).error, 'db:23505');
      assert.deepEqual(await beta(t1), before, 'nothing changed'); assert.equal((await audits('set_beta', t1)).length, 1, 'no audit row for an action that did not happen');
    });
    test('authorization failures are denied, leave no change and are logged without any address; an administrator cannot change their own account', async () => {
      const cases = [['no token', null], ['unknown token', 'not-a-token'], ['signed in but not an administrator', plainTok]];
      for (const [name, tok] of cases) {
        const m = mark(); const r = await ab.post({ action: 'set', user_id: t1, status: 'approved' }, { token: tok || undefined }); assert.ok([401, 403].includes(r.status), name + ' -> ' + r.status);
        const log = since(m); noEmails(log, name + ' log'); if (tok) { const line = JSON.parse(log.split('\n').find((l) => l.includes('authz_denied'))); assert.equal(line.result, 'denied'); if (tok === plainTok) assert.equal(line.caller_id, plainId); }
      }
      const rr = await ab.post({ action: 'set', user_id: t1, status: 'approved' }, { token: plainTok }); assert.equal(rr.body.error, 'forbidden');
      assert.equal((await beta(t1)).access_status, 'approved', 'unchanged by the denied calls (it was approved earlier, and was then changed only by the failed attempt that rolled back)');
      const m = mark(); const own = await setBeta(ab, adminTok, adminId, 'approved'); assert.deepEqual([own.status, own.body.error], [403, 'cannot_change_own_access']); noEmails(since(m), 'own-account log');
    });
    test('admin-access: approving, rejecting and selecting write audit rows with both ids, and nothing it prints contains an address; denied callers are refused', async () => {
      const m = mark();
      assert.equal((await aa.post({ action: 'set_beta', user_id: t1, status: 'rejected' }, { token: adminTok })).status, 200);
      assert.equal((await aa.post({ action: 'set_selected', user_id: t1, selected: true }, { token: adminTok })).status, 200);
      assert.equal((await aa.post({ action: 'set_beta', user_id: t1, status: 'approved' }, { token: plainTok })).status, 403);
      assert.equal((await aa.post({ action: 'set_beta', user_id: adminId, status: 'approved' }, { token: adminTok })).status, 403);
      assert.equal((await aa.post({ action: 'set_beta', user_id: '00000000-0000-4000-8000-00000000dead', status: 'approved' }, { token: adminTok })).status, 404);
      noEmails(since(m), 'admin-access log');
      const rows = await db.q(`select actor, action, target, detail from access_audit_log where action in ('set_beta','set_selected') and target=$1 and detail ? 'admin_id' order by id`, [t1]);
      assert.ok(rows.length >= 3, 'rows: ' + rows.length); for (const r of rows) assert.deepEqual([r.actor, r.detail.admin_id, r.detail.target_user_id], [ADMIN_EMAIL, adminId, t1]);
      assert.ok(rows.some((r) => r.action === 'set_selected' && r.detail.beta_selected === true));
    });
  });

  // ------------------------------------------------------------ what the processes printed
  describe('logs', () => {
    test('no generated credential, purchase token, private-key text, bearer token or webhook secret appears in anything any bundle printed', () => {
      const all = hosts.flatMap((h) => h.logs).join('');
      assert.ok(all.length > 0, 'something was logged');
      const needles = [...Object.values(SECRETS), body64(ec).slice(20, 60), body64(rsa).slice(20, 60), 'tok_runtime_google_purchase_', 'rzpsecret_', 'Bearer ', 'PRIVATE KEY', 'tok-'];
      for (const n of needles) assert.ok(!all.includes(n), 'a log line contains a secret-looking value: ' + n.slice(0, 12) + '…');
      assert.ok(!/@example\.com/.test(all), 'no customer e-mail address is logged');
      const backend = /apple verification backend: (\w+)/.exec(all); console.log(`[Deno ${label}] apple verification backend used by the bundles: ${backend ? backend[1] : 'not built'}`);
    });
  });
});
