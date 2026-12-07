// Apple signed-data hardening, executed against BOTH backends (Apple's official library and the pure-JS fallback), through the same makeAppleVerifier the Edge Functions use:
//   F2  OCSP freshness (thisUpdate / nextUpdate, signature, serial, responder authorisation, unknown / revoked, timeouts) decided once, by applechain.mjs, whatever the backend does internally
//   F3  chain policy (intermediate must be a CA with keyCertSign; the leaf is not a CA and may sign; the chain must end in the pinned root)
//   F4  strict base64url for the JWS signature segment
//   F5  the verification cache: bounded, never caches failures, invalidation is testable
//   F11 an oversized or malformed OCSP answer fails closed
// Real HTTP responders are used where the transport matters; answers are built by tests/db/mkocsp.py (python `cryptography`) so thisUpdate / nextUpdate can be set exactly.
// What this does NOT prove: Apple's real certificates and responder (see tests/sandbox/apple-live-readonly.mjs and supabase/SANDBOX-TEST-MATRIX.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as official from '@apple/app-store-server-library';
import * as jsrsasign from 'jsrsasign';
import { makePureAppleLib } from '../../supabase/functions/_shared/applepure.mjs';
import { makeAppleVerifier } from '../../supabase/functions/_shared/applejws.mjs';
import { OCSP_POLICY, ocspFreshness } from '../../supabase/functions/_shared/applechain.mjs';
import { strictBase64url } from '../../supabase/functions/_shared/applex509.mjs';
import { makePki, txPayload, BUNDLE, APP_ID, freePorts } from './apple-pki.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), DAY = 864e5;
const BACKENDS = { official, pure: makePureAppleLib(jsrsasign) };
const verifier = (lib, pki, o = {}) => makeAppleVerifier({ lib, bundleId: BUNDLE, appAppleId: APP_ID, environments: ['Production'], rootsDer: [pki.rootDer], trustedSha256: [pki.rootSha256], onlineChecks: true, jsr: jsrsasign, ...o });
const outcome = async (fn) => { try { await fn(); return 'ACCEPT'; } catch (e) { return 'REFUSE:' + (e.code ?? e.message) + (e.retryable ? ':retryable' : ''); } };
const ocspAnswer = (pki, o) => execFileSync('python3', ['-W', 'ignore', join(HERE, 'mkocsp.py'), JSON.stringify({ dir: pki.dir, ...o })], { maxBuffer: 1 << 24 });
const sec = (ms) => ms / 1000;
const GOOD = 'ACCEPT', STATUS = 'REFUSE:certificate_status_failed', UNAVAILABLE = 'REFUSE:verification_unavailable:retryable';
const txJws = (pki, id = '2000000000000555') => pki.sign(txPayload({ id, environment: 'Production' }));

/** Starts two HTTP responders (leaf's, intermediate's) whose answers come from `leaf(pki, req)` / `inter(pki, req)`: a Buffer (HTTP 200) or (req, res) => void. */
async function withResponders(pkiOpts, leaf, inter, fn) {
  const [pl, pi] = await freePorts(2);
  const pki = makePki({ ocspLeaf: `http://127.0.0.1:${pl}/`, ocspInter: `http://127.0.0.1:${pi}/`, ...pkiOpts });
  const handler = (get) => (req, res) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => { const a = get(pki); if (typeof a === 'function') return a(req, res); res.writeHead(200, { 'Content-Type': 'application/ocsp-response' }); res.end(a); }); };
  const sl = createServer(handler(leaf)), si = createServer(handler(inter));
  await Promise.all([new Promise((r) => sl.listen(pl, '127.0.0.1', r)), new Promise((r) => si.listen(pi, '127.0.0.1', r))]);
  try { return await fn(pki); } finally { for (const s of [sl, si]) { s.closeAllConnections?.(); s.close(); } }
}
const good = (pki, which, o = {}) => ocspAnswer(pki, { which, ...o });
const forBoth = async (name, run) => { const res = {}; for (const [b, lib] of Object.entries(BACKENDS)) res[b] = await run(lib, b); return res; };
const bothEqual = (name, res, expected) => { for (const [b, v] of Object.entries(res)) assert.equal(v, expected, `${name} [${b}]`); };

// ---------------------------------------------------------------------------------------------- F2: OCSP freshness and answer validation, both backends
const OCSP_CASES = [
  // [name, leaf answer, intermediate answer, expected]
  ['fresh good', (p) => good(p, 'leaf'), (p) => good(p, 'inter'), GOOD],
  ['2-day-old good (thisUpdate -2d, nextUpdate -1d)', (p) => good(p, 'leaf', { thisUpdate: -172800, nextUpdate: -86400 }), (p) => good(p, 'inter'), STATUS],
  ['nextUpdate passed 10 minutes ago', (p) => good(p, 'leaf', { thisUpdate: -3600, nextUpdate: -600 }), (p) => good(p, 'inter'), STATUS],
  ['intermediate answer nextUpdate passed 10 minutes ago', (p) => good(p, 'leaf'), (p) => good(p, 'inter', { thisUpdate: -3600, nextUpdate: -600 }), STATUS],
  ['future-dated (thisUpdate +1 hour)', (p) => good(p, 'leaf', { thisUpdate: 3600, nextUpdate: 90000 }), (p) => good(p, 'inter'), STATUS],
  ['missing nextUpdate', (p) => good(p, 'leaf', { noNext: true }), (p) => good(p, 'inter'), STATUS],
  ['leaf revoked', (p) => good(p, 'leaf', { status: 'revoked' }), (p) => good(p, 'inter'), STATUS],
  ['intermediate revoked', (p) => good(p, 'leaf'), (p) => good(p, 'inter', { status: 'revoked' }), STATUS],
  ['leaf unknown', (p) => good(p, 'leaf', { status: 'unknown' }), (p) => good(p, 'inter'), STATUS],
  ['intermediate unknown', (p) => good(p, 'leaf'), (p) => good(p, 'inter', { status: 'unknown' }), STATUS],
  ['signature byte flipped', (p) => { const b = Buffer.from(good(p, 'leaf')); b[b.length - 3] ^= 1; return b; }, (p) => good(p, 'inter'), STATUS],
  ['answer for the intermediate presented as the leaf answer (wrong serial and issuer)', (p) => good(p, 'inter'), (p) => good(p, 'inter'), STATUS],
  ['answer for another certificate of the same issuer (wrong serial)', (p) => good(p, 'leaf', { subjectFile: join(p.dir, 'ocspl.pem') }), (p) => good(p, 'inter'), STATUS],
  ['responder not authorised: signed by the leaf key (no OCSP-signing purpose)', (p) => good(p, 'leaf', { signer: 'leaf' }), (p) => good(p, 'inter'), STATUS],
  ['responder certificate issued by someone else (untrusted responder)', (p) => { const other = makePki(); return good(p, 'leaf', { signerDir: other.dir, signer: 'ocspl' }); }, (p) => good(p, 'inter'), STATUS],
  ['truncated answer', (p) => { const b = good(p, 'leaf'); return b.subarray(0, b.length >> 1); }, (p) => good(p, 'inter'), STATUS],
  ['empty 200 body', () => Buffer.alloc(0), (p) => good(p, 'inter'), STATUS],
  ['HTML page with HTTP 200 (malformed)', () => Buffer.from('<html>maintenance</html>'), (p) => good(p, 'inter'), STATUS],
  ['oversized answer (beyond the body cap) is refused unparsed', () => Buffer.alloc(OCSP_POLICY.maxBodyBytes + 4096, 0x30), (p) => good(p, 'inter'), STATUS],
  ['responder status unauthorized (a definite refusal)', () => Buffer.from([0x30, 0x03, 0x0a, 0x01, 0x06]), (p) => good(p, 'inter'), STATUS],
  ['responder status tryLater is retryable, never granted', () => Buffer.from([0x30, 0x03, 0x0a, 0x01, 0x03]), (p) => good(p, 'inter'), UNAVAILABLE],
  ['HTTP 503 from the leaf responder is retryable', () => (q, s) => { s.writeHead(503); s.end('no'); }, (p) => good(p, 'inter'), UNAVAILABLE],
  ['connection dropped by the leaf responder is retryable', () => (q) => q.socket.destroy(), (p) => good(p, 'inter'), UNAVAILABLE],
  ['leaf responder unavailable while the intermediate is REVOKED: the refusal wins (not retryable)', () => (q) => q.socket.destroy(), (p) => good(p, 'inter', { status: 'revoked' }), STATUS],
  ['intermediate responder unavailable, leaf good: retryable', (p) => good(p, 'leaf'), () => (q, s) => { s.writeHead(500); s.end('x'); }, UNAVAILABLE],
];
for (const [name, leaf, inter, expected] of OCSP_CASES) {
  test('F2. OCSP, both backends: ' + name, async () => {
    await withResponders({}, (p) => leaf(p), (p) => inter(p), async (pki) => {
      const jws = txJws(pki);
      const res = await forBoth(name, (lib) => outcome(async () => (await verifier(lib, pki)).transaction(jws)));
      bothEqual(name, res, expected);
    });
  });
}

test('F2. a responder that never answers is bounded by the timeout and is RETRYABLE on both backends', async () => {
  await withResponders({}, () => () => { /* never answers */ }, (p) => good(p, 'inter'), async (pki) => {
    const jws = txJws(pki), policy = { ...OCSP_POLICY, timeoutMs: 400 };
    const t0 = Date.now();
    const res = await forBoth('timeout', (lib) => outcome(async () => (await verifier(lib, pki, { policy })).transaction(jws)));
    bothEqual('timeout', res, UNAVAILABLE);
    assert.ok(Date.now() - t0 < 8000, 'the request is aborted, not left hanging');
  });
});

test('F2. one skew policy with exact boundaries, applied identically on both backends (injected clock, injected responder)', async () => {
  const pki = makePki({ ocsp: 'http://ocsp.test.invalid/' });
  const T = Math.floor(Date.now() / 1000) * 1000, skew = OCSP_POLICY.skewMs, nextAt = T + 3600_000;          // whole seconds: OCSP times have no fraction
  const body = ocspAnswer(pki, { which: 'leaf', thisUpdateAt: sec(T - 600_000), nextUpdateAt: sec(nextAt) });
  const interBody = ocspAnswer(pki, { which: 'inter', thisUpdateAt: sec(T - 600_000), nextUpdateAt: sec(T + 86_400_000) });
  const serve = (leafBody) => async (url, init) => {
    // the leaf and intermediate share one URL here: tell them apart by the request's issuer key hash (the request differs per certificate)
    const req = Buffer.from(init.body).toString('hex'); return new Response(serveWhich(req, leafBody), { status: 200 });
  };
  // identify the intermediate request: it is built from (inter, root), the leaf one from (leaf, inter); we build both requests the same way the guard does and compare
  const reqOf = (cert, issuer) => new jsrsasign.KJUR.asn1.ocsp.OCSPRequest({ reqList: [{ issuerCert: jsrsasign.hextopem(issuer.hex, 'CERTIFICATE'), subjectCert: jsrsasign.hextopem(cert.hex, 'CERTIFICATE'), alg: 'sha256' }] }).getEncodedHex();
  const x = (der) => { const c = new jsrsasign.X509(); c.readCertHex(Buffer.from(der).toString('hex')); return c; };
  const leafC = x(Buffer.from(pki.x5c[0], 'base64')), interC = x(Buffer.from(pki.x5c[1], 'base64')), rootC = x(Buffer.from(pki.x5c[2], 'base64'));
  const leafReq = reqOf(leafC, interC), interReq = reqOf(interC, rootC);
  function serveWhich(reqHex, leafBody) { return reqHex === leafReq ? leafBody : reqHex === interReq ? interBody : Buffer.alloc(0); }
  const jws = txJws(pki);
  const at = async (lib, nowMs) => outcome(async () => (await verifier(lib, pki, { fetchFn: serve(body), now: () => nowMs })).transaction(jws));
  // nextUpdate boundary: accepted up to and including nextUpdate + skew, refused one millisecond later
  for (const [b, lib] of Object.entries(BACKENDS)) {
    assert.equal(await at(lib, nextAt), GOOD, 'at nextUpdate [' + b + ']');
    assert.equal(await at(lib, nextAt + skew), GOOD, 'at nextUpdate + skew [' + b + ']');
    assert.equal(await at(lib, nextAt + skew + 1), STATUS, 'one ms past nextUpdate + skew [' + b + ']');
    assert.equal(await at(lib, nextAt + 2 * 86_400_000), STATUS, 'two days later [' + b + ']');
  }
  // thisUpdate boundary (pure function, the same one the guard calls)
  const base = { thisUpdateMs: 1_000_000, nextUpdateMs: 5_000_000 };
  assert.deepEqual(ocspFreshness({ ...base, nowMs: base.thisUpdateMs - skew }), { ok: true });
  assert.equal(ocspFreshness({ ...base, nowMs: base.thisUpdateMs - skew - 1 }).reason, 'future_dated');
  assert.deepEqual(ocspFreshness({ ...base, nowMs: base.nextUpdateMs + skew }), { ok: true });
  assert.equal(ocspFreshness({ ...base, nowMs: base.nextUpdateMs + skew + 1 }).reason, 'expired');
  assert.equal(ocspFreshness({ thisUpdateMs: 1, nextUpdateMs: undefined, nowMs: 1 }).reason, 'next_update_missing');
  assert.equal(ocspFreshness({ thisUpdateMs: 1, nextUpdateMs: NaN, nowMs: 1 }).reason, 'next_update_unreadable');
  assert.equal(ocspFreshness({ thisUpdateMs: NaN, nextUpdateMs: 5, nowMs: 1 }).reason, 'this_update_unreadable');
  assert.equal(ocspFreshness({ thisUpdateMs: 10, nextUpdateMs: 5, nowMs: 7 }).reason, 'next_update_before_this_update');
});

// ---------------------------------------------------------------------------------------------- F3: chain policy
test('F3. chain policy: invalid intermediates and leaves are refused identically by both backends; a valid chain (pathLen 0 included) is accepted', async () => {
  const variants = [
    ['baseline', {}, GOOD],
    ['intermediate pathLen:0', { interBase: 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign' }, GOOD],
    ['intermediate keyUsage without keyCertSign', { interBase: 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature' }, 'REFUSE:signature_or_chain_invalid'],
    ['intermediate with no keyUsage at all', { interBase: 'basicConstraints=critical,CA:TRUE' }, 'REFUSE:signature_or_chain_invalid'],
    ['intermediate CA:FALSE', { interBase: 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,keyCertSign' }, 'REFUSE:signature_or_chain_invalid'],
    ['intermediate with no basicConstraints', { interBase: 'keyUsage=critical,keyCertSign' }, 'REFUSE:signature_or_chain_invalid'],
    ['leaf CA:TRUE', { leafBase: 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature' }, 'REFUSE:signature_or_chain_invalid'],
    ['leaf keyUsage keyCertSign only (cannot sign)', { leafBase: 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,keyCertSign' }, 'REFUSE:signature_or_chain_invalid'],
    ['leaf with no keyUsage (allowed: the extension is optional)', { leafBase: 'basicConstraints=critical,CA:FALSE' }, GOOD],
    ['leaf without Apple\'s marker extension', { leafMarker: false }, 'REFUSE:signature_or_chain_invalid'],
    ['intermediate without Apple\'s marker extension', { interMarker: false }, 'REFUSE:signature_or_chain_invalid'],
  ];
  for (const [name, o, expected] of variants) {
    const pki = makePki(o);
    const res = await forBoth(name, (lib) => outcome(async () => (await verifier(lib, pki, { onlineChecks: false })).transaction(txJws(pki))));
    bothEqual('F3 ' + name, res, expected);
  }
});

test('F3. unexpected chain structure: wrong length, and a chain that ends in a root we do not pin, are refused by both backends', async () => {
  const pki = makePki(), other = makePki();
  const cases = [
    ['two certificates', pki.sign(txPayload({ environment: 'Production' }), { x5c: pki.x5c.slice(0, 2) })],
    ['four certificates', pki.sign(txPayload({ environment: 'Production' }), { x5c: [...pki.x5c, pki.x5c[2]] })],
    ['chain ends in an attacker root', pki.sign(txPayload({ environment: 'Production' }), { x5c: [pki.x5c[0], pki.x5c[1], other.x5c[2]] })],
    ['attacker chain, attacker signature', other.sign(txPayload({ environment: 'Production' }))],
  ];
  for (const [name, jws] of cases) {
    const res = await forBoth(name, (lib) => outcome(async () => (await verifier(lib, pki, { onlineChecks: false })).transaction(jws)));
    for (const [b, v] of Object.entries(res)) assert.match(v, /^REFUSE:/, `${name} [${b}] -> ${v}`);
  }
});

// ---------------------------------------------------------------------------------------------- F4: strict base64url
test('F4. strict base64url: unit cases', () => {
  const b = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 37 + 11) & 255));
  const url = b.toString('base64url'), std = b.toString('base64');
  assert.deepEqual(Buffer.from(strictBase64url(url)), b, 'a canonical value decodes');
  assert.equal(strictBase64url(url + '='), null, 'padding');
  assert.equal(strictBase64url(std.replace(/=+$/, '') + '=='), null);
  assert.equal(strictBase64url('AA*A'), null, 'invalid character');
  assert.equal(strictBase64url('AA A'), null, 'whitespace');
  assert.equal(strictBase64url('AAAAA'), null, 'length % 4 == 1');
  assert.equal(strictBase64url(''), null); assert.equal(strictBase64url(undefined), null); assert.equal(strictBase64url(12), null);
  assert.equal(strictBase64url('QR'), null, 'non-canonical: unused bits are not zero');   // 'QQ' is canonical for 0x41
  assert.deepEqual(Array.from(strictBase64url('QQ')), [0x41]);
});

test('F4. a signature in any non-canonical encoding is refused by both backends; the canonical one is accepted', async () => {
  const pki = makePki(); const jws = txJws(pki); const [h, p, s] = jws.split('.');
  const raw = Buffer.from(s, 'base64url');
  const last = s[s.length - 1], alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const sib = alphabet[(alphabet.indexOf(last) & ~15) | ((alphabet.indexOf(last) & 15) ^ 1)];                 // same 64 bytes, different (non-canonical) last character
  assert.deepEqual(Buffer.from(s.slice(0, -1) + sib, 'base64url'), raw, 'the sibling decodes to the same bytes (lenient decoders accept it)');
  const variants = [
    ['canonical (the valid Apple form)', s, GOOD],
    ['standard alphabet with padding', raw.toString('base64'), 'REFUSE:signature_or_chain_invalid'],
    ['url alphabet with padding appended', s + '==', 'REFUSE:signature_or_chain_invalid'],
    ['non-canonical trailing bits', s.slice(0, -1) + sib, 'REFUSE:signature_or_chain_invalid'],
    ['stray character inside', s.slice(0, 10) + '*' + s.slice(11), 'REFUSE:signature_or_chain_invalid'],
    ['whitespace inside', s.slice(0, 10) + ' ' + s.slice(10), 'REFUSE:signature_or_chain_invalid'],
    ['malformed length (one character extra)', s + 'A', 'REFUSE:signature_or_chain_invalid'],
    ['truncated', s.slice(0, -4), 'REFUSE:signature_or_chain_invalid'],
  ];
  for (const [name, sig, expected] of variants) {
    const res = await forBoth(name, (lib) => outcome(async () => (await verifier(lib, pki, { onlineChecks: false })).transaction([h, p, sig].join('.'))));
    bothEqual('F4 ' + name, res, expected);
  }
  // the standard alphabet with characters that differ from url: force one by searching a signature with '+' or '/' (try a few signatures)
  let found = null; for (let i = 0; i < 60 && !found; i++) { const j = pki.sign(txPayload({ id: '20000000009' + i, environment: 'Production' })); const sg = j.split('.')[2]; if (/[-_]/.test(sg)) found = j; }
  assert.ok(found, 'a signature using - or _ was found');
  const [h2, p2, s2] = found.split('.'), stdForm = Buffer.from(s2, 'base64url').toString('base64');
  const res = await forBoth('std alphabet', (lib) => outcome(async () => (await verifier(lib, pki, { onlineChecks: false })).transaction([h2, p2, stdForm].join('.'))));
  bothEqual('F4 standard alphabet characters', res, 'REFUSE:signature_or_chain_invalid');
});

// ---------------------------------------------------------------------------------------------- F5: cache safety (injected clock and responder: deterministic)
function cacheRig(pki, { leafNextOffsetMs = 86_400_000 } = {}) {
  const T0 = Date.now(); let clock = T0, revoked = false, requests = 0, down = false, frozen = null, forced = null;
  const reqOf = (cert, issuer) => new jsrsasign.KJUR.asn1.ocsp.OCSPRequest({ reqList: [{ issuerCert: jsrsasign.hextopem(issuer.hex, 'CERTIFICATE'), subjectCert: jsrsasign.hextopem(cert.hex, 'CERTIFICATE'), alg: 'sha256' }] }).getEncodedHex();
  const x = (b64) => { const c = new jsrsasign.X509(); c.readCertHex(Buffer.from(b64, 'base64').toString('hex')); return c; };
  const leafReq = reqOf(x(pki.x5c[0]), x(pki.x5c[1])), interReq = reqOf(x(pki.x5c[1]), x(pki.x5c[2]));
  const mk = (which, status, thisAt, nextAt) => ocspAnswer(pki, { which, status, thisUpdateAt: sec(thisAt), nextUpdateAt: sec(nextAt) });
  const fetchFn = async (url, init) => {
    requests++; if (down) throw new TypeError('network down');
    const hex = Buffer.from(init.body).toString('hex'), leaf = hex === leafReq;
    const status = forced && leaf ? forced : leaf && revoked ? 'revoked' : 'good';
    if (frozen) return new Response(frozen[leaf ? 'leaf' : 'inter'], { status: 200 });                    // a responder (or an attacker) replaying the answers it gave earlier
    return new Response(mk(leaf ? 'leaf' : 'inter', status, clock - 600_000, clock + (leaf ? leafNextOffsetMs : 86_400_000)), { status: 200 });
  };
  return { fetchFn, now: () => clock, advance: (ms) => { clock += ms; }, revoke: () => { revoked = true; }, setDown: (v) => { down = v; }, requests: () => requests, force: (st) => { forced = st; },
    freeze: () => { frozen = { leaf: mk('leaf', 'good', clock - 600_000, clock + leafNextOffsetMs), inter: mk('inter', 'good', clock - 600_000, clock + 86_400_000) }; } };
}

test('F5. cache: a good verdict is reused for at most cacheMaxMs; revocation is noticed after that; invalidation works; failures are never cached', async () => {
  for (const [b, lib] of Object.entries(BACKENDS)) {
    const pki = makePki({ ocsp: 'http://ocsp.test.invalid/' }), rig = cacheRig(pki);
    const v = await verifier(lib, pki, { fetchFn: rig.fetchFn, now: rig.now }), jws = txJws(pki);
    assert.equal(OCSP_POLICY.cacheMaxMs, 5 * 60 * 1000, 'the explicit maximum is five minutes');
    assert.equal(await outcome(() => v.transaction(jws)), GOOD, b); const n1 = rig.requests(); assert.equal(n1, 2);
    assert.equal(await outcome(() => v.transaction(jws)), GOOD); assert.equal(rig.requests(), n1, 'within the window: no new request [' + b + ']');
    rig.revoke();
    assert.equal(await outcome(() => v.transaction(jws)), GOOD, 'residual delay: a revocation inside the cache window is not yet noticed (documented) [' + b + ']');
    rig.advance(OCSP_POLICY.cacheMaxMs - 1000); assert.equal(await outcome(() => v.transaction(jws)), GOOD, 'still inside the window');
    rig.advance(2000); assert.equal(await outcome(() => v.transaction(jws)), STATUS, 'past the window the revocation is noticed [' + b + ']');
    // a refusal is not cached: the next call asks again
    const n2 = rig.requests(); assert.equal(await outcome(() => v.transaction(jws)), STATUS); assert.ok(rig.requests() > n2, 'refusals are never cached [' + b + ']');
  }
});

test('F5. cache: explicit invalidation, an unreachable responder is never cached as good, and a verdict never outlives the answer\'s own validity', async () => {
  for (const [b, lib] of Object.entries(BACKENDS)) {
    const pki = makePki({ ocsp: 'http://ocsp.test.invalid/' }), rig = cacheRig(pki, { leafNextOffsetMs: 120_000 });          // the leaf answer is valid for only two more minutes
    const v = await verifier(lib, pki, { fetchFn: rig.fetchFn, now: rig.now }), jws = txJws(pki);
    assert.equal(await outcome(() => v.transaction(jws)), GOOD); assert.equal(v.guard.cacheSize(), 1);
    rig.revoke(); v.guard.clearCache(); assert.equal(v.guard.cacheSize(), 0);
    assert.equal(await outcome(() => v.transaction(jws)), STATUS, 'after invalidation the revocation is seen at once [' + b + ']');
    // a new verifier, responder down: retryable, and nothing is cached
    const v2 = await verifier(lib, pki, { fetchFn: rig.fetchFn, now: rig.now }); rig.setDown(true);
    assert.equal(await outcome(() => v2.transaction(jws)), UNAVAILABLE); assert.equal(v2.guard.cacheSize(), 0, 'an unavailable verdict is not cached [' + b + ']');
  }
  // validity bound: good with a two-minute answer; after three minutes the answer's validity (plus skew) has ended, so the verdict is not reused even though cacheMaxMs is five minutes
  const pki = makePki({ ocsp: 'http://ocsp.test.invalid/' });
  const rig = cacheRig(pki, { leafNextOffsetMs: 120_000 }); const v = await verifier(official, pki, { fetchFn: rig.fetchFn, now: rig.now }), jws = txJws(pki);
  assert.equal(await outcome(() => v.transaction(jws)), GOOD); const n = rig.requests();
  rig.advance(90_000); assert.equal(await outcome(() => v.transaction(jws)), GOOD); assert.equal(rig.requests(), n, 'inside the answer\'s validity: reused');
  rig.advance(60_000); await outcome(() => v.transaction(jws)); assert.ok(rig.requests() > n, 'past the answer\'s validity: asked again, never reused');
});

// ---------------------------------------------------------------------------------------------- errors carry no secrets
test('F11. refusals expose a code only: no certificate, token or answer bytes in the error', async () => {
  await withResponders({}, (p) => good(p, 'leaf', { status: 'revoked' }), (p) => good(p, 'inter'), async (pki) => {
    const jws = txJws(pki);
    for (const [b, lib] of Object.entries(BACKENDS)) {
      try { await (await verifier(lib, pki)).transaction(jws); assert.fail('accepted'); } catch (e) {
        assert.equal(e.code, 'certificate_status_failed'); assert.ok(!String(e.message).includes(pki.x5c[0].slice(0, 20)), b); assert.equal(e.message, 'certificate_status_failed');
      }
    }
  });
});

test('Phase 2. an expired cached verdict is never accepted: past the answer\'s nextUpdate (plus skew) a replayed old answer is refused, an unreachable responder is "try again", and the cache is not consulted', async () => {
  for (const [b, lib] of Object.entries(BACKENDS)) {
    const pki = makePki({ ocsp: 'http://ocsp.test.invalid/' }), rig = cacheRig(pki, { leafNextOffsetMs: 120_000 });
    const v = await verifier(lib, pki, { fetchFn: rig.fetchFn, now: rig.now }), jws = txJws(pki);
    assert.equal(await outcome(() => v.transaction(jws)), GOOD); assert.equal(v.guard.cacheSize(), 1);
    rig.freeze();                                                                                          // from now on the responder only repeats the answer it gave at t0 (valid for 2 minutes)
    rig.advance(120_000 + OCSP_POLICY.skewMs + 1000);                                                      // inside the 5-minute cache window, but past the answer's nextUpdate and its skew allowance
    const n = rig.requests(); assert.equal(await outcome(() => v.transaction(jws)), STATUS, 'the stale answer is refused [' + b + ']'); assert.ok(rig.requests() > n, 'the cache was not used for an expired verdict [' + b + ']');
    assert.equal(v.guard.cacheSize(), 0, 'and nothing stale was stored');
    rig.setDown(true); assert.equal(await outcome(() => v.transaction(jws)), UNAVAILABLE, 'responder down: fail closed, never "good from cache" [' + b + ']');
  }
});

test('Phase 2. revoked and unknown answers are refused and never cached as good; the next call asks again', async () => {
  for (const [b, lib] of Object.entries(BACKENDS)) for (const status of ['revoked', 'unknown']) {
    const pki = makePki({ ocsp: 'http://ocsp.test.invalid/' }), rig = cacheRig(pki); rig.force(status);
    const v = await verifier(lib, pki, { fetchFn: rig.fetchFn, now: rig.now }), jws = txJws(pki);
    assert.equal(await outcome(() => v.transaction(jws)), STATUS, status + ' refused [' + b + ']'); assert.equal(v.guard.cacheSize(), 0);
    const n = rig.requests(); assert.equal(await outcome(() => v.transaction(jws)), STATUS); assert.ok(rig.requests() > n, status + ' was not cached [' + b + ']');
    rig.force(null); assert.equal(await outcome(() => v.transaction(jws)), GOOD, 'recovers when Apple answers good [' + b + ']');
  }
});

test('Phase 2. the cache limit is five minutes and the cache entry can never outlive nextUpdate (policy constants)', () => {
  assert.equal(OCSP_POLICY.cacheMaxMs, 300_000); assert.equal(OCSP_POLICY.skewMs, 60_000); assert.equal(OCSP_POLICY.maxBodyBytes, 65536); assert.equal(OCSP_POLICY.timeoutMs, 10_000);
  assert.ok(Object.isFrozen(OCSP_POLICY), 'the policy cannot be changed at run time');
});
