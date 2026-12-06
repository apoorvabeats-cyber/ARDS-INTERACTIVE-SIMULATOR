// A throw-away certificate chain shaped like Apple's (root -> intermediate -> leaf, with Apple's marker extensions) and a signer for App Store JWS, so the REAL verification code
// (Apple's official library, supabase/functions/_shared/applejws.mjs) runs against genuinely signed data. Test keys only: nothing here is, or can be mistaken for, an Apple key.
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateKey, sign as cSign, createHash } from 'node:crypto';

const ossl = (dir, ...a) => execFileSync('openssl', a, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '');   // 20260101000000Z
const b64u = (b) => Buffer.from(b).toString('base64url');
const DAY = 864e5;

/**
 * opts: { leafFrom, leafTo, interFrom, interTo, leafMarker (default true), interMarker (default true), ocsp (URI put in the certificates) }
 * Dates are ms. Defaults: valid from 30 days ago to 300 days ahead.
 */
export function makePki(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'applepki-'));
  const now = Date.now();
  const leafFrom = opts.leafFrom ?? now - 30 * DAY, leafTo = opts.leafTo ?? now + 300 * DAY;
  const interFrom = opts.interFrom ?? now - 60 * DAY, interTo = opts.interTo ?? now + 600 * DAY;
  const aiaOf = (u) => (u ? `authorityInfoAccess=OCSP;URI:${u}\n` : '');
  const aiaInter = aiaOf(opts.ocspInter ?? opts.ocsp), aiaLeaf = aiaOf(opts.ocspLeaf ?? opts.ocsp);        // the intermediate's status is answered by the ROOT's responder, the leaf's by the INTERMEDIATE's
  writeFileSync(join(dir, 'ca.cnf'), `[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nnew_certs_dir=.\nserial=serial\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n` +
    `[ext_inter]\n${opts.interBase ?? 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign'}\n${aiaInter}${opts.interMarker === false ? '' : '1.2.840.113635.100.6.2.1=DER:0500\n'}` +
    `[ext_ocsp]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=OCSPSigning\n` +
    `[ext_leaf]\n${opts.leafBase ?? 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature'}\n${aiaLeaf}${opts.leafMarker === false ? '' : '1.2.840.113635.100.6.11.1=DER:0500\n'}`);
  writeFileSync(join(dir, 'index.txt'), ''); writeFileSync(join(dir, 'serial'), '1000\n');
  ossl(dir, 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1', '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-subj', '/CN=Test Root CA (not Apple)/O=Test', '-days', '3650',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  const issue = (name, curve, subj, ext, from, to, signer) => {
    ossl(dir, 'ecparam', '-name', curve, '-genkey', '-noout', '-out', name + '.key');
    ossl(dir, 'req', '-new', '-key', name + '.key', '-subj', subj, '-out', name + '.csr');
    ossl(dir, 'ca', '-batch', '-config', 'ca.cnf', '-cert', signer + '.pem', '-keyfile', signer + '.key', '-in', name + '.csr', '-out', name + '.pem', '-extensions', ext, '-startdate', stamp(from), '-enddate', stamp(to), '-notext');
  };
  issue('inter', 'secp384r1', '/CN=Test Intermediate (not Apple)/O=Test', 'ext_inter', interFrom, interTo, 'root');
  issue('leaf', 'prime256v1', '/CN=Test Signing Leaf (not Apple)/O=Test', 'ext_leaf', leafFrom, leafTo, 'inter');
  // Delegated OCSP signing certificates (what real CAs use): the library accepts an OCSP answer only from the issuer itself (when self-signed) or from a certificate the issuer issued with the ocspSigning purpose.
  issue('ocspi', 'secp384r1', '/CN=Test OCSP Signer for Intermediate (not Apple)/O=Test', 'ext_ocsp', interFrom, interTo, 'root');
  issue('ocspl', 'secp384r1', '/CN=Test OCSP Signer for Leaf (not Apple)/O=Test', 'ext_ocsp', interFrom, interTo, 'inter');
  const der = (n) => { ossl(dir, 'x509', '-in', n + '.pem', '-outform', 'DER', '-out', n + '.der'); return readFileSync(join(dir, n + '.der')); };
  const root = der('root'), inter = der('inter'), leaf = der('leaf');
  const leafKey = createPrivateKey(readFileSync(join(dir, 'leaf.key')));
  const colon = (b) => createHash('sha256').update(b).digest('hex').toUpperCase().match(/../g).join(':');
  const pki = {
    dir,
    /** Marks a certificate revoked in the issuing database (what an OCSP responder then reports). which: 'leaf' (issued by the intermediate) or 'inter' (issued by the root). */
    revoke(which) { const issuer = which === 'leaf' ? 'inter' : 'root'; ossl(dir, 'ca', '-config', 'ca.cnf', '-cert', issuer + '.pem', '-keyfile', issuer + '.key', '-revoke', which + '.pem'); },
    /** A REAL OCSP responder (openssl's) for one issuer, on the given port (openssl 3 cannot bind to loopback only; the responder lives for one test). Start it AFTER revoking. Returns { close }. */
    ocspResponder(which, port, o = {}) {
      const issuer = which === 'leaf' ? 'inter' : 'root', signer = which === 'leaf' ? 'ocspl' : 'ocspi';
      const child = spawn('openssl', ['ocsp', '-index', 'index.txt', '-port', String(port), '-CA', issuer + '.pem', '-rsigner', signer + '.pem', '-rkey', signer + '.key', '-ndays', String(o.ndays ?? 1)], { cwd: dir, stdio: 'ignore' });
      return { close: () => new Promise((r) => { child.once('exit', r); child.kill('SIGKILL'); }), ready: () => new Promise((r) => setTimeout(r, 400)) };
    },
    leafKey,
    rootDer: new Uint8Array(root), rootSha256: colon(root),
    x5c: [leaf.toString('base64'), inter.toString('base64'), root.toString('base64')],
    /** Signs payload as an App Store JWS. o.x5c overrides the chain in the header; o.key signs with another key; o.alg overrides the header's alg. */
    sign(payload, o = {}) {
      const head = b64u(JSON.stringify({ alg: o.alg ?? 'ES256', x5c: o.x5c ?? pki.x5c, typ: 'JWT' })), body = b64u(JSON.stringify(payload));
      const sig = cSign('sha256', Buffer.from(head + '.' + body), { key: o.key ?? leafKey, dsaEncoding: 'ieee-p1363' });
      return head + '.' + body + '.' + b64u(sig);
    },
  };
  return pki;
}

export const BUNDLE = 'com.ccu.app', APP_ID = 1234567890;

/** Payload builders shaped like Apple's documented JWSTransactionDecodedPayload and notification payload. */
export const txPayload = (o = {}) => {
  const now = o.signedDate ?? Date.now();
  return { transactionId: o.id ?? '2000000000000001', originalTransactionId: o.original ?? o.id ?? '2000000000000001', bundleId: o.bundleId ?? BUNDLE, productId: o.productId ?? 'ccu_monthly',
    purchaseDate: o.purchased ?? now, originalPurchaseDate: o.originalPurchased ?? o.purchased ?? now, expiresDate: o.expiry ?? now + 30 * DAY, quantity: 1, type: 'Auto-Renewable Subscription',
    appAccountToken: o.account, inAppOwnershipType: 'PURCHASED', signedDate: now, environment: o.environment ?? 'Production', transactionReason: 'PURCHASE', storefront: 'IND', storefrontId: '143467',
    price: o.price ?? 79000, currency: o.currency ?? 'INR', ...(o.revoked ? { revocationDate: o.revoked, revocationReason: o.reason ?? 0 } : {}) };
};
export const renewalPayload = (o = {}) => ({ originalTransactionId: o.original ?? '2000000000000001', autoRenewProductId: 'ccu_monthly', productId: 'ccu_monthly', autoRenewStatus: o.autoRenew ? 1 : 0, environment: o.environment ?? 'Production', signedDate: o.signedDate ?? Date.now(), recentSubscriptionStartDate: Date.now() });
export const notificationPayload = (pki, o = {}) => ({
  notificationType: o.type ?? 'DID_RENEW', ...(o.subtype ? { subtype: o.subtype } : {}), notificationUUID: o.uuid ?? 'aaaaaaaa-0000-4000-8000-000000000001', version: '2.0', signedDate: o.signedDate ?? Date.now(),
  data: { environment: o.environment ?? 'Production', bundleId: o.bundleId ?? BUNDLE, ...(o.noAppId ? {} : { appAppleId: o.appAppleId ?? APP_ID }), bundleVersion: '1', ...(o.tx ? { signedTransactionInfo: pki.sign(o.tx, o.signOpts) } : {}), ...(o.renewal ? { signedRenewalInfo: pki.sign(o.renewal, o.signOpts) } : {}) },
});

/** Free local TCP ports (so certificates can carry the responder addresses before the responders start). */
export async function freePorts(n) {
  const servers = [], ports = [];
  for (let i = 0; i < n; i++) { const sv = createServer(); await new Promise((r) => sv.listen(0, '127.0.0.1', r)); servers.push(sv); ports.push(sv.address().port); }
  await Promise.all(servers.map((sv) => new Promise((r) => sv.close(r))));
  return ports;
}
