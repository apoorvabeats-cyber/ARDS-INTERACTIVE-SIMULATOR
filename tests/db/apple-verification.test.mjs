// Apple App Store signed data: cryptographic verification, executed. The REAL verifier (Apple's official library behind supabase/functions/_shared/applejws.mjs) checks JWS that are
// genuinely signed with a test chain (apple-pki.mjs). Part A needs no database. Part B drives the store flow on a real PostgreSQL with a fake App Store server that returns signed data.
// What this proves: our wiring rejects bad signatures, untrusted/expired chains, wrong app/environment, mismatched ids, and never lets unverified data change an account.
// What it does NOT prove: that Apple's real certificates, OCSP responders and payloads behave as the test chain does. That needs real sandbox notifications (README-access.md, "Live integration limits").
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as official from '@apple/app-store-server-library';
import * as jsrsasign from 'jsrsasign';
import { makePureAppleLib } from '../../supabase/functions/_shared/applepure.mjs';
// APPLE_LIB=pure runs this whole file against the pure-JS implementation used where the official library cannot run (Supabase's hosted Deno 2.1.4)
const lib = process.env.APPLE_LIB === 'pure' ? makePureAppleLib(jsrsasign) : official;
import { AppleVerifyError } from '../../supabase/functions/_shared/appleerror.mjs';
import { makeAppleVerifier, APPLE_ROOT_CA_G3_DER_B64, APPLE_ROOT_CA_G3_SHA256, sha256Colon } from '../../supabase/functions/_shared/applejws.mjs';
import { makeAppleApi } from '../../supabase/functions/_shared/appleapi.mjs';
import { freshDb, stopServer } from './harness.mjs';
import { fakeStores, wireStore } from './support.mjs';
import { makePki, txPayload, renewalPayload, notificationPayload, BUNDLE, APP_ID } from './apple-pki.mjs';
after(stopServer);

const DAY = 864e5;
const PKI = makePki();                                                    // the good chain, shared (key generation is slow)
const verifierFor = (pki, o = {}) => makeAppleVerifier({ lib, bundleId: BUNDLE, appAppleId: APP_ID, environments: ['Sandbox', 'Production'], rootsDer: [pki.rootDer], trustedSha256: [pki.rootSha256], onlineChecks: false, jsr: jsrsasign, ...o });
const rejects = async (p, code) => { await assert.rejects(p, (e) => { assert.ok(e instanceof AppleVerifyError, 'an AppleVerifyError: ' + e); if (code) assert.equal(e.code, code); return true; }); };

// ---------------------------------------------------------------- A. the verifier itself
test('A1. a transaction and a notification signed by the trusted chain verify, and the verified values are returned', async () => {
  const v = await verifierFor(PKI);
  const t = await v.transaction(PKI.sign(txPayload({ id: '2000000000000009', original: '2000000000000001' })));
  assert.equal(t.tx.transactionId, '2000000000000009'); assert.equal(t.tx.originalTransactionId, '2000000000000001'); assert.equal(t.env, 'Production');
  const n = await v.notification(PKI.sign(notificationPayload(PKI, { type: 'DID_RENEW', tx: txPayload({}), renewal: renewalPayload({ autoRenew: true }) })));
  assert.equal(n.notificationType, 'DID_RENEW'); assert.equal(n.tx.productId, 'ccu_monthly'); assert.equal(n.renewal.autoRenewStatus, 1); assert.equal(n.environment, 'Production');
});

test('A2. a payload changed after signing is rejected (the decoded payload is never trusted on its own)', async () => {
  const v = await verifierFor(PKI), jws = PKI.sign(txPayload({ price: 79000 }));
  const [h, , s] = jws.split('.');
  const forged = Buffer.from(JSON.stringify(txPayload({ price: 1, expiry: Date.now() + 3650 * DAY }))).toString('base64url');
  await rejects(v.transaction(h + '.' + forged + '.' + s), 'signature_or_chain_invalid');
  await rejects(v.notification(h + '.' + forged + '.' + s));
});

test('A3. a chain that is genuine but whose JWS was signed by a different key is rejected', async () => {
  const other = makePki(); const v = await verifierFor(PKI);
  await rejects(v.transaction(PKI.sign(txPayload(), { key: other.sign.length ? undefined : undefined, x5c: PKI.x5c, alg: 'ES256', ...{ key: (await import('node:crypto')).generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey } })), 'signature_or_chain_invalid');
});

test('A4. an untrusted certificate chain (a different root) is rejected, however well formed', async () => {
  const attacker = makePki(); const v = await verifierFor(PKI);
  await rejects(v.transaction(attacker.sign(txPayload())), 'signature_or_chain_invalid');
  await rejects(v.notification(attacker.sign(notificationPayload(attacker, { tx: txPayload() }))));
});

test('A5. wrong bundle id is rejected, for the transaction and for the notification', async () => {
  const v = await verifierFor(PKI);
  await rejects(v.transaction(PKI.sign(txPayload({ bundleId: 'com.other.app' }))), 'wrong_app');
  await rejects(v.notification(PKI.sign(notificationPayload(PKI, { bundleId: 'com.other.app', tx: txPayload({ bundleId: 'com.other.app' }) }))), 'wrong_app');
});

test('A6. wrong environment is rejected: Production-only refuses Sandbox data, Sandbox-only refuses Production data, and Xcode / LocalTesting can never be enabled', async () => {
  const prod = await verifierFor(PKI, { environments: ['Production'] }), sand = await verifierFor(PKI, { environments: ['Sandbox'] });
  await rejects(prod.transaction(PKI.sign(txPayload({ environment: 'Sandbox' }))), 'wrong_environment');
  await rejects(sand.transaction(PKI.sign(txPayload({ environment: 'Production' }))), 'wrong_environment');
  await rejects(sand.notification(PKI.sign(notificationPayload(PKI, { environment: 'Production', tx: txPayload({ environment: 'Production' }) }))), 'wrong_environment');
  // "Xcode" data is not signed by Apple at all; a verifier that accepted it would skip the signature check
  await rejects(sand.transaction(PKI.sign(txPayload({ environment: 'Xcode' }))), 'wrong_environment');
  await rejects(verifierFor(PKI, { environments: ['Xcode'] }), 'environment_not_allowed:Xcode');
  await rejects(verifierFor(PKI, { environments: ['LocalTesting'] }), 'environment_not_allowed:LocalTesting');
  // both environments allowed: each kind of data finds its own verifier
  const both = await verifierFor(PKI); assert.equal((await both.transaction(PKI.sign(txPayload({ environment: 'Production' })))).env, 'Production');
});

test('A7. in Production the app\'s Apple id must match; a Production verifier cannot be built without one', async () => {
  const v = await verifierFor(PKI, { environments: ['Production'] });
  await rejects(v.notification(PKI.sign(notificationPayload(PKI, { environment: 'Production', appAppleId: 999, tx: txPayload({ environment: 'Production' }) }))), 'wrong_app');
  assert.equal((await v.notification(PKI.sign(notificationPayload(PKI, { environment: 'Production', tx: txPayload({ environment: 'Production' }) })))).environment, 'Production');
  await rejects(verifierFor(PKI, { environments: ['Production'], appAppleId: undefined }), 'not_configured:app_apple_id');
});

test('A8. expired and not-yet-valid certificates are rejected (leaf, intermediate)', async () => {
  const now = Date.now();
  for (const [name, o] of [['expired leaf', { leafFrom: now - 400 * DAY, leafTo: now - 40 * DAY }], ['leaf not yet valid', { leafFrom: now + 10 * DAY, leafTo: now + 400 * DAY }], ['expired intermediate', { interFrom: now - 800 * DAY, interTo: now - 5 * DAY }]]) {
    const pki = makePki(o); const v = await verifierFor(pki);
    await assert.rejects(v.transaction(pki.sign(txPayload())), (e) => e instanceof AppleVerifyError && !e.retryable, name);
  }
});

test('A9. a malformed chain is rejected: wrong length, a missing Apple marker extension, an alg other than the signing key\'s, no signature', async () => {
  const v = await verifierFor(PKI);
  await rejects(v.transaction(PKI.sign(txPayload(), { x5c: PKI.x5c.slice(0, 2) })), 'bad_certificate');       // Apple's library requires exactly leaf + intermediate + root
  await rejects(v.transaction(PKI.sign(txPayload(), { x5c: [] })), 'bad_certificate');
  await rejects(v.transaction(PKI.sign(txPayload(), { x5c: [PKI.x5c[0], PKI.x5c[0], PKI.x5c[2]] })), 'signature_or_chain_invalid');   // right length, wrong certificates
  const noLeafMarker = makePki({ leafMarker: false }), noInterMarker = makePki({ interMarker: false });
  await rejects((await verifierFor(noLeafMarker)).transaction(noLeafMarker.sign(txPayload())), 'signature_or_chain_invalid');
  await rejects((await verifierFor(noInterMarker)).transaction(noInterMarker.sign(txPayload())), 'signature_or_chain_invalid');
  const [h, p] = PKI.sign(txPayload()).split('.');
  await rejects(v.transaction(h + '.' + p + '.'), 'signature_or_chain_invalid');
  await rejects(v.transaction('not-a-jws'), 'malformed'); await rejects(v.transaction(undefined), 'malformed');
  const none = Buffer.from(JSON.stringify({ alg: 'none', x5c: PKI.x5c })).toString('base64url');
  await assert.rejects(v.transaction(none + '.' + p + '.AAAA'), (e) => e instanceof AppleVerifyError);
});

test('A10. the trusted root is pinned: Apple\'s own root matches the fingerprint, anything else is refused when the verifier is built', async () => {
  const real = Uint8Array.from(atob(APPLE_ROOT_CA_G3_DER_B64), (c) => c.charCodeAt(0));
  assert.equal(await sha256Colon(real), APPLE_ROOT_CA_G3_SHA256, 'the embedded Apple Root CA - G3 has the pinned fingerprint');
  const v = await makeAppleVerifier({ lib, bundleId: BUNDLE, appAppleId: APP_ID, jsr: jsrsasign });                // defaults: Apple's root, online checks on, Production ONLY
  assert.deepEqual(v.environments, ['Production']);
  await rejects(makeAppleVerifier({ lib, bundleId: BUNDLE, appAppleId: APP_ID, rootsDer: [PKI.rootDer], jsr: jsrsasign }), 'untrusted_root_certificate');            // a root that is not the pinned one
  const bad = real.slice(); bad[bad.length - 5] ^= 1;
  await rejects(makeAppleVerifier({ lib, bundleId: BUNDLE, appAppleId: APP_ID, rootsDer: [bad], jsr: jsrsasign }), 'untrusted_root_certificate');                      // a corrupted copy of Apple's root
  await rejects(makeAppleVerifier({ lib, appAppleId: APP_ID }), 'not_configured:bundle_id');
  // data signed by our TEST chain is not accepted by a verifier built the production way
  await rejects(v.transaction(PKI.sign(txPayload())), 'signature_or_chain_invalid');
});

test('A11. with revocation checks on (the production default) an unreachable certificate-status service is a RETRYABLE failure, never "valid"', async () => {
  const pki = makePki({ ocsp: 'http://127.0.0.1:9/ocsp' });                                     // nothing listens there
  const v = await verifierFor(pki, { onlineChecks: true });
  await assert.rejects(v.transaction(pki.sign(txPayload())), (e) => e instanceof AppleVerifyError && e.retryable === true && e.code === 'verification_unavailable');
  await assert.rejects(v.notification(pki.sign(notificationPayload(pki, { tx: txPayload() }))), (e) => e.retryable === true);
  // a certificate with no certificate-status address cannot be checked online: rejected, not skipped
  const v2 = await verifierFor(PKI, { onlineChecks: true });
  await assert.rejects(v2.transaction(PKI.sign(txPayload())), (e) => e instanceof AppleVerifyError && !e.retryable);
});

test('A12. transaction id and original transaction id must be the ones asked for', async () => {
  const v = await verifierFor(PKI), jws = PKI.sign(txPayload({ id: '2000000000000009', original: '2000000000000001' }));
  assert.ok(await v.transaction(jws, { transactionId: '2000000000000009', originalTransactionId: '2000000000000001' }));
  await rejects(v.transaction(jws, { transactionId: '2000000000000008' }), 'transaction_id_mismatch');
  await rejects(v.transaction(jws, { originalTransactionId: '2000000000000002' }), 'original_transaction_id_mismatch');
  await rejects(v.transaction(PKI.sign({ ...txPayload(), transactionId: undefined })), 'transaction_ids_missing');
  await rejects(v.notification(PKI.sign(notificationPayload(PKI, { tx: txPayload({ original: '2000000000000001' }), renewal: renewalPayload({ original: '2000000000000002' }) }))), 'original_transaction_id_mismatch');
});

// ---------------------------------------------------------------- B. the whole flow, signed data in, real database
/** An App Store server that answers with SIGNED data (like Apple's), signed by `pki`. */
function appleServer(pki, { env = 'Production' } = {}) {
  const s = { txs: {}, renewals: {}, calls: [], tamper: null, down: false };
  s.tx = (id, o = {}) => { s.txs[id] = txPayload({ id, environment: env, ...o }); return s.txs[id]; };
  s.get = async (path) => {
    s.calls.push(path); if (s.down) return { ok: false, status: 500, data: null, env };
    let m = /transactions\/([^/]+)$/.exec(path);
    if (m) { const t = s.txs[decodeURIComponent(m[1])]; if (!t) return { ok: false, status: 404, data: null, env }; return { ok: true, status: 200, env, data: { signedTransactionInfo: s.tamper ? s.tamper(pki.sign(t)) : pki.sign(t) } }; }
    m = /subscriptions\/([^/]+)$/.exec(path);
    if (m) {
      const orig = decodeURIComponent(m[1]), mine = Object.values(s.txs).filter((t) => t.originalTransactionId === orig).sort((a, b) => b.purchaseDate - a.purchaseDate);
      if (!mine.length) return { ok: false, status: 404, data: null, env };
      const r = s.renewals[orig];
      return { ok: true, status: 200, env, data: { environment: env, bundleId: BUNDLE, data: [{ subscriptionGroupIdentifier: 'g1', lastTransactions: [{ originalTransactionId: orig, status: 1, signedTransactionInfo: s.tamper ? s.tamper(pki.sign(mine[0])) : pki.sign(mine[0]), ...(r ? { signedRenewalInfo: pki.sign(r) } : {}) }] }] } };
    }
    return { ok: false, status: 404, data: null, env };
  };
  return s;
}
async function setupApple(pki = PKI) {
  const db = await freshDb(); const server = appleServer(pki);
  const verifier = await verifierFor(pki); const api = makeAppleApi({ get: server.get, verifier });
  const w = wireStore(db, fakeStores(), { apple: { current: api.current, transaction: api.transaction, verifyNotification: api.verifyNotification } });
  const u = await db.user();
  return { db, server, w, u, pki, api };
}
const subRow = async (db, u) => (await db.q(`select * from user_subscriptions where user_id=$1 and platform='apple'`, [u]))[0];
const evCount = async (db) => Number((await db.q(`select count(*)::int n from payment_events where gateway='apple'`))[0].n);
const audits = (db, action) => db.q(`select detail from access_audit_log where action=$1`, [action]);
const signedNote = (pki, o) => pki.sign(notificationPayload(pki, o));

test('B1. a verified notification is only a prompt: a renewal is applied from the (also verified) App Store API read', async () => {
  const { db, server, w, u, pki } = await setupApple();
  const exp1 = Date.now() + 28 * DAY;
  server.tx('2000000000000001', { original: '2000000000000001', account: u, expiry: exp1, price: 79000, currency: 'INR' });
  assert.equal((await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000001' })).status, 200);
  const exp2 = exp1 + 30 * DAY;
  server.tx('2000000000000002', { original: '2000000000000001', account: u, expiry: exp2, purchased: exp1, price: 79000, currency: 'INR' });
  const r = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: signedNote(pki, { type: 'DID_RENEW', uuid: 'b1-uuid-0001', tx: server.txs['2000000000000002'] }) });
  assert.equal(r.status, 200); assert.equal(r.body.duplicate, false);
  const row = await subRow(db, u); assert.ok(Math.abs(new Date(row.expiry_date).getTime() - exp2) < 2000, 'the store expiry is used as it is');
  const p = await db.q(`select order_id, price_micros, currency from store_periods where user_id=$1 order by purchased_at`, [u]);
  assert.deepEqual(p.map((x) => [x.order_id, Number(x.price_micros), x.currency]), [['2000000000000001', 79000000, 'INR'], ['2000000000000002', 79000000, 'INR']]);
  await db.close();
});

test('B2. a notification with an invalid signature changes nothing: no state, no event row, one audit line, answered 401', async () => {
  const { db, server, w, u, pki } = await setupApple();
  server.tx('2000000000000001', { account: u, expiry: Date.now() + 28 * DAY });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000001' });
  const before = await subRow(db, u), ev0 = await evCount(db);
  const good = signedNote(pki, { type: 'REFUND', uuid: 'b2-uuid-0001', tx: txPayload({ id: '2000000000000001', revoked: Date.now() }) });
  const [h, p, s] = good.split('.');
  const bad = [h, p, Buffer.from(s, 'base64url').reverse().toString('base64url')].join('.');                // signature bytes scrambled
  const r = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: bad });
  assert.equal(r.status, 401);
  const after = await subRow(db, u); assert.equal(after.version, before.version); assert.equal(after.subscription_status, 'active');
  assert.equal(await evCount(db), ev0, 'nothing recorded as an event'); assert.equal(w.sent.length, 1, 'only the purchase email; none for the forged refund');
  assert.equal((await audits(db, 'apple_notification_rejected')).length, 1);
  assert.equal((await db.q(`select count(*)::int n from store_periods where status='reversed'`))[0].n, 0);
  await db.close();
});

test('B3. a forged refund signed by an untrusted chain cannot end anyone\'s access', async () => {
  const { db, server, w, u } = await setupApple();
  const attacker = makePki();
  server.tx('2000000000000001', { account: u, expiry: Date.now() + 28 * DAY });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000001' });
  const r = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: signedNote(attacker, { type: 'REFUND', uuid: 'b3-uuid-0001', tx: txPayload({ id: '2000000000000001', revoked: Date.now() }) }) });
  assert.equal(r.status, 401); assert.equal((await subRow(db, u)).subscription_status, 'active');
  await db.close();
});

test('B4. a replayed notification (same signed payload, or the same notification id re-signed) is applied once: one reversal, one email', async () => {
  const { db, server, w, u, pki } = await setupApple();
  server.tx('2000000000000001', { original: '2000000000000001', account: u, expiry: Date.now() + 28 * DAY });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000001' });
  const revokedAt = Date.now() + 1000;
  server.tx('2000000000000001', { original: '2000000000000001', account: u, expiry: Date.now() + 28 * DAY, revoked: revokedAt, reason: 0 });
  const payload = signedNote(pki, { type: 'REFUND', uuid: 'b4-uuid-0001', signedDate: revokedAt, tx: server.txs['2000000000000001'] });
  const first = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: payload });
  const again = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: payload });
  const resigned = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: signedNote(pki, { type: 'REFUND', uuid: 'b4-uuid-0001', signedDate: revokedAt + 5000, tx: server.txs['2000000000000001'] }) });
  assert.equal(first.body.duplicate, false); assert.equal(again.body.duplicate, true); assert.equal(resigned.body.duplicate, true);
  assert.equal(w.sent.filter((m) => m.kind === 'reversal').length, 1, 'one reversal email'); assert.equal(await evCount(db), 1);
  assert.equal((await db.q(`select count(*)::int n from store_periods where status='reversed'`))[0].n, 1);
  // a different notification id for the SAME refund (Apple re-sending as a new notification) still reverses nothing twice
  const third = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: signedNote(pki, { type: 'REFUND', uuid: 'b4-uuid-0002', signedDate: revokedAt + 9000, tx: server.txs['2000000000000001'] }) });
  assert.equal(third.status, 200); assert.equal(w.sent.filter((m) => m.kind === 'reversal').length, 1, 'still one reversal email');
  await db.close();
});

test('B5. data returned by the App Store API is verified too: a tampered or wrongly signed API answer grants nothing', async () => {
  const { db, server, w, u, pki } = await setupApple();
  server.tx('2000000000000001', { account: u, expiry: Date.now() + 28 * DAY });
  server.tamper = (jws) => { const [h, , s] = jws.split('.'); return h + '.' + Buffer.from(JSON.stringify(txPayload({ id: '2000000000000001', account: u, expiry: Date.now() + 3650 * DAY }))).toString('base64url') + '.' + s; };
  const r = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000001' });
  assert.equal(r.status, 502); assert.equal(r.body.error, 'apple_data_unverifiable'); assert.equal(await subRow(db, u), undefined, 'no subscription row was created');
  server.tamper = null;
  // an answer for a DIFFERENT transaction than the one asked about
  server.tx('2000000000000007', { account: u, expiry: Date.now() + 28 * DAY }); server.txs['2000000000000008'] = server.txs['2000000000000007'];
  const r2 = await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000008' });
  assert.equal(r2.status, 502); assert.equal(await subRow(db, u), undefined);
  // an API answer signed by an untrusted chain
  const evil = appleServer(makePki()); evil.tx('2000000000000001', { account: u, expiry: Date.now() + 28 * DAY });
  const api2 = makeAppleApi({ get: evil.get, verifier: await verifierFor(pki) });
  const w2 = wireStore(db, fakeStores(), { apple: { current: api2.current, transaction: api2.transaction, verifyNotification: api2.verifyNotification } });
  assert.equal((await w2.flow.verifyApplePurchase(w2.deps, { userId: u, transactionId: '2000000000000001' })).status, 502); assert.equal(await subRow(db, u), undefined);
  await db.close();
});

test('B6. a certificate-status outage and a missing configuration are retryable / "not configured", never a grant and never a silent drop', async () => {
  const { db, server, w, u, pki } = await setupApple();
  const ocspPki = makePki({ ocsp: 'http://127.0.0.1:9/ocsp' });
  const v = await verifierFor(ocspPki, { onlineChecks: true });
  const server2 = appleServer(ocspPki);
  const api = makeAppleApi({ get: server2.get, verifier: v });
  const w2 = wireStore(db, fakeStores(), { apple: { current: api.current, transaction: api.transaction, verifyNotification: api.verifyNotification } });
  await assert.rejects(w2.flow.handleAppleSignedNotification(w2.deps, { signedPayload: ocspPki.sign(notificationPayload(ocspPki, { tx: txPayload({ id: '2000000000000001' }) })) }), (e) => e.retryable === true);   // -> 500, Apple delivers again
  assert.equal(await evCount(db), 0, 'no event recorded, so the retry is processed');
  server2.tx('2000000000000001', { account: u, expiry: Date.now() + 28 * DAY });
  const r = await w2.flow.verifyApplePurchase(w2.deps, { userId: u, transactionId: '2000000000000001' });
  assert.equal(r.status, 503); assert.equal(await subRow(db, u), undefined);
  const notConfigured = { ...w.deps, apple: { ...w.deps.apple, verifyNotification: async () => { throw new AppleVerifyError('not_configured:bundle_id'); }, current: async () => { throw new AppleVerifyError('not_configured:bundle_id'); } } };
  assert.equal((await w.flow.handleAppleSignedNotification(notConfigured, { signedPayload: 'a.b.c' })).status, 503);
  assert.equal((await w.flow.verifyApplePurchase(notConfigured, { userId: u, transactionId: '2000000000000001' })).status, 503);
  await db.close();
});

test('B7. a notification for a wrong product, or about someone else\'s subscription, changes nothing', async () => {
  const { db, server, w, u, pki } = await setupApple(); const u2 = await db.user();
  server.tx('2000000000000001', { account: u, expiry: Date.now() + 28 * DAY });
  await w.flow.verifyApplePurchase(w.deps, { userId: u, transactionId: '2000000000000001' });
  const before = await subRow(db, u);
  server.tx('2000000000000050', { original: '2000000000000050', productId: 'other_product', account: u2, expiry: Date.now() + 28 * DAY });
  const r = await w.flow.handleAppleSignedNotification(w.deps, { signedPayload: signedNote(pki, { type: 'SUBSCRIBED', uuid: 'b7-uuid-0001', tx: server.txs['2000000000000050'] }) });
  assert.equal(r.status, 200); assert.equal((await subRow(db, u)).version, before.version); assert.equal(await subRow(db, u2), undefined, 'an unknown purchase is not attached to anyone by a notification');
  const v = await w.flow.verifyApplePurchase(w.deps, { userId: u2, transactionId: '2000000000000001' });
  assert.equal(v.status, 403, 'a transaction bound to another account cannot be claimed');
  await db.close();
});

// ---------------------------------------------------------------- C. revocation against a REAL OCSP responder (openssl's), over real HTTP
// What this proves: the library's OCSP path works end to end with our wiring (good / revoked leaf / revoked intermediate / unknown / server error / garbage), in a normal Node process.
// What it does NOT prove: that Apple's own responders (ocsp.apple.com) answer in the same shape. See tests/runtime/README.md.
import { createServer as createHttp } from 'node:http';
import { freePorts } from './apple-pki.mjs';

async function ocspSetup(fn) {
  const [pl, pi] = await freePorts(2); const pki = makePki({ ocspLeaf: `http://127.0.0.1:${pl}/`, ocspInter: `http://127.0.0.1:${pi}/` }); const started = [];
  const start = async () => { for (const [w, port] of [['leaf', pl], ['inter', pi]]) { const r = pki.ocspResponder(w, port); started.push(r); } await started[0].ready(); };
  try { return await fn({ pki, start, ports: { leaf: pl, inter: pi } }); } finally { await Promise.all(started.map((r) => r.close())); }
}
const signedTx = (pki) => pki.sign(txPayload({ id: '2000000000000077' }));

test('C1. revocation on, every certificate reported "good" by a real OCSP responder: verified', async () => {
  await ocspSetup(async ({ pki, start }) => {
    await start(); const v = await verifierFor(pki, { onlineChecks: true });
    const t = await v.transaction(signedTx(pki)); assert.equal(t.tx.transactionId, '2000000000000077');
    assert.ok(await v.notification(pki.sign(notificationPayload(pki, { tx: txPayload({}) }))), 'a notification verifies the same way');
  });
});
test('C2. a REVOKED signing certificate is rejected (not retryable: it will never become valid)', async () => {
  await ocspSetup(async ({ pki, start }) => {
    pki.revoke('leaf'); await start(); const v = await verifierFor(pki, { onlineChecks: true });
    await rejects(v.transaction(signedTx(pki)), 'certificate_status_failed');                                  // exactly the revocation failure, not some other certificate problem
    await assert.rejects(v.notification(pki.sign(notificationPayload(pki, { tx: txPayload({}) }))), (e) => e instanceof AppleVerifyError && !e.retryable && e.code === 'certificate_status_failed');
  });
});
test('C3. a REVOKED intermediate certificate is rejected', async () => {
  await ocspSetup(async ({ pki, start }) => {
    pki.revoke('inter'); await start(); const v = await verifierFor(pki, { onlineChecks: true });
    await rejects(v.transaction(signedTx(pki)), 'certificate_status_failed');
  });
});
test('C4. a responder that answers with an HTTP error is RETRYABLE; one that answers with garbage (HTTP 200) is rejected, never accepted', async () => {
  const [pl, pi] = await freePorts(2); const mk = (status, body) => new Promise((r) => { const s = createHttp((req, res) => { req.resume(); res.writeHead(status, { 'Content-Type': 'application/ocsp-response' }); res.end(body); }); s.listen(0, '127.0.0.1', () => r(s)); });
  for (const [status, body, retry] of [[500, 'boom', true], [200, '<html>maintenance</html>', false], [200, Buffer.from([0x30, 0x03, 0x0a, 0x01, 0x02]), true], [200, Buffer.from([0x30, 0x03, 0x0a, 0x01, 0x03]), true], [200, Buffer.from([0x30, 0x03, 0x0a, 0x01, 0x06]), false]]) {      // 500 | an HTML page | OCSP responder statuses internalError and tryLater (the verdict is not available yet: retryable) | unauthorized (a definite refusal)
    const sv = await mk(status, body), u = `http://127.0.0.1:${sv.address().port}/`;
    try {
      const pki = makePki({ ocsp: u }); const v = await verifierFor(pki, { onlineChecks: true });
      await assert.rejects(v.transaction(signedTx(pki)), (e) => { assert.ok(e instanceof AppleVerifyError); assert.equal(e.retryable, retry, status + ' ' + String(body).slice(0, 20) + ' -> ' + e.code); return true; });
    } finally { await new Promise((r) => sv.close(r)); }
  }
  void pl; void pi;
});
test('C5. a certificate whose serial the responder does not know ("unknown") is rejected', async () => {
  await ocspSetup(async ({ pki, start }) => {
    const fs = await import('node:fs'); const idx = pki.dir + '/index.txt'; fs.writeFileSync(idx, '');          // the responder's database no longer lists any certificate
    await start(); const v = await verifierFor(pki, { onlineChecks: true });
    await rejects(v.transaction(signedTx(pki)), 'certificate_status_failed');
  });
});
