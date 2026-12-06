// The official Apple library and the pure-JS verifier (used where the official one cannot run: Supabase's hosted Deno 2.1.4) must reach the SAME decision, with the same error code,
// on the same input. Cases: valid data, tampering, wrong chain, expiry, wrong app / environment, random bit flips. No database. Run: node --test apple-differential.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as official from '@apple/app-store-server-library';
import * as jsrsasign from 'jsrsasign';
import { makePureAppleLib } from '../../supabase/functions/_shared/applepure.mjs';
import { X509Certificate } from 'node:crypto';
import { AppleVerifyError } from '../../supabase/functions/_shared/appleerror.mjs';
import { makeAppleVerifier, chooseAppleLib, probeX509 } from '../../supabase/functions/_shared/applejws.mjs';
import { makePki, txPayload, notificationPayload, renewalPayload, BUNDLE, APP_ID } from './apple-pki.mjs';

const pure = makePureAppleLib(jsrsasign), DAY = 864e5;
const build = (lib, pki, o = {}) => makeAppleVerifier({ lib, bundleId: BUNDLE, appAppleId: APP_ID, environments: ['Sandbox', 'Production'], rootsDer: [pki.rootDer], trustedSha256: [pki.rootSha256], onlineChecks: false, jsr: jsrsasign, ...o });
const outcome = async (fn) => { try { const r = await fn(); return 'ok:' + (r.tx?.transactionId ?? r.renewal?.originalTransactionId ?? r.notificationType); } catch (e) { return 'err:' + (e.code ?? e.message) + (e.retryable ? ':retryable' : ''); } };
// A damaged certificate or an unreadable signed date is refused by both; which of the two refusal codes (bad_certificate / signature_or_chain_invalid) is reported can differ (OpenSSL and jsrsasign
// notice damage at different moments; the official library skips the date check when signedDate is unreadable, the pure verifier refuses). ACCEPT vs REFUSE never differs.
const norm = (o) => (/^err:(bad_certificate|signature_or_chain_invalid)/.test(o) ? 'err:chain_or_signature' : o);
const both = async (pki, jws, kind = 'transaction', o) => {
  const a = await build(official, pki, o), b = await build(pure, pki, o);
  return [await outcome(() => a[kind](jws)), await outcome(() => b[kind](jws))];
};
const same = async (name, pki, jws, kind, o) => { const [a, b] = await both(pki, jws, kind, o); assert.equal(b, a, name + ': official=' + a + ' pure=' + b); return a; };

const good = makePki();
const expired = makePki({ leafFrom: Date.now() - 400 * DAY, leafTo: Date.now() - 10 * DAY });
const notYet = makePki({ leafFrom: Date.now() + 10 * DAY, leafTo: Date.now() + 400 * DAY });
const noLeafMarker = makePki({ leafMarker: false }), noInterMarker = makePki({ interMarker: false });
const attacker = makePki();

test('D1. valid transactions, renewals and notifications give the same answer', async () => {
  assert.match(await same('tx', good, good.sign(txPayload({ id: '2000000000000042' }))), /^ok:2000000000000042/);
  assert.match(await same('renewal', good, good.sign(renewalPayload({ autoRenew: true })), 'renewal'), /^ok:/);
  assert.match(await same('notification', good, good.sign(notificationPayload(good, { type: 'DID_RENEW', tx: txPayload({}), renewal: renewalPayload({}) })), 'notification'), /^ok:/);
});

test('D2. wrong app, wrong environment, Production-only and Sandbox-only verifiers agree', async () => {
  await same('prod data, sandbox-only verifier', good, good.sign(txPayload({ environment: 'Production' })), 'transaction', { environments: ['Sandbox'] });
  await same('sandbox data, prod-only verifier', good, good.sign(txPayload({ environment: 'Sandbox' })), 'transaction', { environments: ['Production'] });
  await same('other bundle', good, good.sign(txPayload({ bundleId: 'com.evil.app' })));
  await same('notification, other bundle', good, good.sign(notificationPayload(good, { type: 'DID_RENEW', tx: txPayload({ bundleId: 'com.evil.app' }), bundleId: 'com.evil.app' })), 'notification');
});

test('D3. chains: untrusted root, expired, not yet valid, missing marker extensions, swapped certificates agree', async () => {
  assert.match(await same('attacker chain', good, attacker.sign(txPayload({}))), /^err:signature_or_chain_invalid/);
  assert.match(await same('expired leaf', expired, expired.sign(txPayload({}))), /^err:/);
  assert.match(await same('not yet valid', notYet, notYet.sign(txPayload({}))), /^err:/);
  assert.match(await same('no leaf marker', noLeafMarker, noLeafMarker.sign(txPayload({}))), /^err:signature_or_chain_invalid/);
  assert.match(await same('no intermediate marker', noInterMarker, noInterMarker.sign(txPayload({}))), /^err:signature_or_chain_invalid/);
  await same('short chain', good, good.sign(txPayload({}), { x5c: good.x5c.slice(0, 2) }));
  await same('empty chain', good, good.sign(txPayload({}), { x5c: [] }));
  await same('leaf twice', good, good.sign(txPayload({}), { x5c: [good.x5c[0], good.x5c[0], good.x5c[2]] }));
  await same('reversed chain', good, good.sign(txPayload({}), { x5c: [...good.x5c].reverse() }));
  await same('root where intermediate belongs', good, good.sign(txPayload({}), { x5c: [good.x5c[0], good.x5c[2], good.x5c[2]] }));
});

test('D4. tampering: payload, signature, header, truncation, alg none, garbage agree (500 bit-flip mutations of one valid JWS)', async () => {
  const jws = good.sign(txPayload({ id: '2000000000000077' })), [h, p, sg] = jws.split('.');
  const flip = (s, i) => { const c = s.split(''); const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; c[i] = alphabet[(alphabet.indexOf(c[i]) + 1) % 64]; return c.join(''); };
  const a = await build(official, good), b = await build(pure, good);
  let n = 0, accepted = 0;
  const parts = { 0: h, 1: p, 2: sg };
  for (let k = 0; k < 500; k++) {
    const which = k % 3, s = parts[which], i = (k * 7919) % s.length;
    const t = [h, p, sg]; t[which] = flip(s, i);
    const m = t.join('.');
    const [ra, rb] = [await outcome(() => a.transaction(m)), await outcome(() => b.transaction(m))];
    assert.equal(rb.startsWith('ok') , ra.startsWith('ok'), `mutation ${k} (part ${which} char ${i}): official=${ra} pure=${rb}`);
    if (!ra.startsWith('ok')) assert.equal(norm(rb), norm(ra), `mutation ${k} (part ${which} char ${i}): official=${ra} pure=${rb}`); else accepted++;
    n++;
  }
  assert.equal(n, 500);
  assert.ok(accepted < 20, 'almost every mutation is refused (only non-significant base64 bits may survive): ' + accepted);
  for (const m of ['', 'a.b', 'a.b.c.d', h + '.' + p, h + '.' + p + '.', jws.slice(0, -4), 'x.' + p + '.' + sg, Buffer.from(JSON.stringify({ alg: 'none', x5c: good.x5c })).toString('base64url') + '.' + p + '.AAAA']) {
    const [ra, rb] = [await outcome(() => a.transaction(m)), await outcome(() => b.transaction(m))];
    assert.ok(ra.startsWith('err') && rb.startsWith('err'), `refused: official=${ra} pure=${rb} for ${m.slice(0, 20)}`);
  }
});

test('D5. a notification whose inner signed transaction is forged is refused by both', async () => {
  const forged = attacker.sign(txPayload({ id: '2000000000000099' }));
  const note = good.sign({ ...notificationPayload(good, { type: 'DID_RENEW', tx: txPayload({}) }), data: { environment: 'Sandbox', bundleId: BUNDLE, appAppleId: APP_ID, signedTransactionInfo: forged } });
  assert.match(await same('forged inner', good, note, 'notification'), /^err:/);
});

test('D6. the runtime probe: a runtime whose X509Certificate lacks members (Supabase\'s Deno 2.1.4) gets the pure-JS verifier; with no usable implementation the answer is "not configured", never "verified"', () => {
  const der = good.rootDer;
  assert.deepEqual(probeX509(X509Certificate, der), { ok: true, missing: [] }, 'Node implements everything the official library needs');
  assert.equal(chooseAppleLib({ official, pure, X509Certificate, der }).backend, 'official');
  class Lacking { constructor() {} get raw() { throw new Error('Not implemented'); } toString() { throw new Error('Not implemented'); } get publicKey() { return {}; } verify() { throw new Error('Not implemented'); } checkIssued() { throw new Error('Not implemented'); } get infoAccess() { throw new Error('Not implemented'); } }
  const p = probeX509(Lacking, der); assert.equal(p.ok, false); assert.deepEqual(p.missing.sort(), ['checkIssued', 'infoAccess', 'raw', 'toString', 'verify']);
  assert.equal(chooseAppleLib({ official, pure, X509Certificate: Lacking, der }).backend, 'pure');
  assert.throws(() => chooseAppleLib({ official, pure: undefined, X509Certificate: Lacking, der }), (e) => e instanceof AppleVerifyError && /^not_configured:runtime_unsupported/.test(e.code));
  assert.deepEqual(probeX509(class { constructor() { throw new Error('x'); } }, der), { ok: false, missing: ['constructor'] });
});
