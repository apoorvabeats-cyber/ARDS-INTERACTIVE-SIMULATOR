// A drop-in replacement for the part of @apple/app-store-server-library that this project uses (SignedDataVerifier), for runtimes where Node's X509Certificate is incomplete.
//
// WHY THIS EXISTS. Supabase's hosted Edge Runtime is compatible with Deno 2.1.4. There, node:crypto's X509Certificate does not implement raw, toString, verify, infoAccess or checkIssued,
// and Apple's library needs all of them: on Deno 2.1.4 EVERY verification fails (tests/runtime). This module does the same checks with jsrsasign (pure JavaScript) and the standard
// fetch API only. It is selected by storeio.ts only when the official library cannot run (a startup probe), and tests/db/apple-differential.test.mjs runs both implementations over the same
// signed data and the same real OCSP responders to show that they agree.
//
// WHAT IS CHECKED (the same as Apple's library):
//   * the JWS header carries exactly three certificates (leaf, intermediate, root); the signature is ES256; the JWS signature verifies with the leaf's key
//   * the intermediate is signed by one of OUR trusted roots (the caller pins Apple Root CA G3), the leaf by the intermediate; the intermediate is a CA;
//     Apple's marker extensions are present (leaf 1.2.840.113635.100.6.11.1, intermediate 1.2.840.113635.100.6.2.1)
//   * every certificate is within its validity (at the signing time, or now when online checks are on); the root is the trusted one, never the one the sender supplied
//   * with online checks: an OCSP answer for the leaf and for the intermediate must be "good", signed by the issuer or by a delegated responder with the OCSP-signing purpose,
//     fresh, and for the right certificate. An unreachable responder or an HTTP error is RETRYABLE (never "valid")
//   * the bundle id, app id (Production) and environment of the payload must be ours
// Not supported, on purpose: Xcode / local-testing environments (their data is not signed by Apple).

const MAX_SKEW = 60000, CACHE_MS = 15 * 60 * 1000, CACHE_MAX = 32, OCSP_TIMEOUT_MS = 15000;
const LEAF_MARKER = "1.2.840.113635.100.6.11.1", INTER_MARKER = "1.2.840.113635.100.6.2.1";

export const VerificationStatus = { OK: 0, VERIFICATION_FAILURE: 1, RETRYABLE_VERIFICATION_FAILURE: 2, INVALID_APP_IDENTIFIER: 3, INVALID_ENVIRONMENT: 4, INVALID_CHAIN_LENGTH: 5, INVALID_CERTIFICATE: 6, FAILURE: 7 };
for (const [k, v] of Object.entries({ ...VerificationStatus })) VerificationStatus[v] = k;                 // numeric and named lookups, like a TypeScript enum
export const Environment = { SANDBOX: "Sandbox", PRODUCTION: "Production", XCODE: "Xcode", LOCAL_TESTING: "LocalTesting" };
export class VerificationException extends Error {
  constructor(status, cause) { super("verification:" + VerificationStatus[status]); this.status = status; this.cause = cause; }
}
const fail = (status, cause) => new VerificationException(VerificationStatus[status], cause);

const bytesToHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
const b64uBytes = (s) => { const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(s).length / 4) * 4, "=")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
const b64uJson = (s) => JSON.parse(new TextDecoder().decode(b64uBytes(s)));
const sha1Hex = async (hex) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-1", Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)))));
const parseTime = (s) => {                                         // "YYMMDDHHMMSSZ", "YYYYMMDDHHMMSSZ" or the same without Z
  let t = String(s).replace(/Z$/i, ""); if (t.length === 12) t = (Number(t.slice(0, 2)) < 50 ? "20" : "19") + t;
  const m = t.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/); if (!m) return new Date(NaN);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
};

const CURVES = { "2a8648ce3d030107": ["P-256", 32], "2b81040022": ["P-384", 48], "2b81040023": ["P-521", 66] };
const derSigToRaw = (hex, size) => {                                                                          // ECDSA-Sig-Value (SEQUENCE of two INTEGERS) -> r||s, each `size` bytes
  const b = Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)); let p = 0;
  const len = () => { let l = b[p++]; if (l & 0x80) { const n = l & 0x7f; l = 0; for (let i = 0; i < n; i++) l = l * 256 + b[p++]; } return l; };
  if (b[p++] !== 0x30) throw new Error("bad signature"); const total = len(); if (p + total !== b.length) throw new Error("bad signature");
  const out = new Uint8Array(size * 2);
  for (let part = 0; part < 2; part++) {
    if (b[p++] !== 0x02) throw new Error("bad signature"); let l = len(), v = b.subarray(p, p + l); p += l;
    while (v.length > size && v[0] === 0) v = v.subarray(1); if (v.length > size) throw new Error("bad signature");
    out.set(v, part * size + size - v.length);
  }
  return out;
};

/** jsr: the jsrsasign module (npm:jsrsasign@11). Returns { SignedDataVerifier, VerificationException, VerificationStatus, Environment } shaped like the official library. */
export function makePureAppleLib(jsrModule) {
  const jsr = jsrModule.default ?? jsrModule, { X509, KJUR, ASN1HEX, hextopem } = jsr;
  // A certificate that is not well-formed X.509 DER is INVALID_CERTIFICATE (the official library, through OpenSSL's ASN.1 templates, does the same); jsrsasign alone accepts some damaged ones
  // until first use. This checks the universal structure of Certificate / TBSCertificate / Name / Validity / SubjectPublicKeyInfo / Extensions, and the string types of names.
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const hexBytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
  const kids = (hex, idx) => { const out = [], end = ASN1HEX.getVidx(hex, idx) + ASN1HEX.getVblen(hex, idx) * 2; let p = ASN1HEX.getVidx(hex, idx); while (p < end) { const n = ASN1HEX.getVidx(hex, p) + ASN1HEX.getVblen(hex, p) * 2; if (n > end) return null; out.push({ idx: p, tag: parseInt(hex.substr(p, 2), 16) }); p = n; } return p === end ? out : null; };
  const SEQ = 0x30, SET = 0x31, OID = 0x06, OCT = 0x04, BIT = 0x03, INT = 0x02, BOOL = 0x01;
  const is = (c, tag) => c && c.tag === tag;
  const bitOk = (hex, c) => is(c, BIT) && ASN1HEX.getVblen(hex, c.idx) >= 1 && parseInt(hex.substr(ASN1HEX.getVidx(hex, c.idx), 2), 16) <= 7;     // BIT STRING: the count of unused bits is 0..7
  const algOk = (hex, c) => { if (!is(c, SEQ)) return false; const k = kids(hex, c.idx); return !!k && k.length >= 1 && is(k[0], OID); };
  const nameOk = (hex, c) => {
    if (!is(c, SEQ)) return false; const rdns = kids(hex, c.idx); if (!rdns) return false;
    for (const r of rdns) { if (!is(r, SET)) return false; const avs = kids(hex, r.idx); if (!avs || !avs.length) return false;
      for (const a of avs) { if (!is(a, SEQ)) return false; const kv = kids(hex, a.idx); if (!kv || kv.length !== 2 || !is(kv[0], OID)) return false;
        const v = hex.substr(ASN1HEX.getVidx(hex, kv[1].idx), ASN1HEX.getVblen(hex, kv[1].idx) * 2), bytes = () => hexBytes(v);
        if (kv[1].tag === 0x13 && !/^[A-Za-z0-9 '()+,\-./:=?]*$/.test(String.fromCharCode(...bytes()))) return false;
        if (kv[1].tag === 0x0c) { try { utf8.decode(bytes()); } catch { return false; } }
        if (kv[1].tag === 0x16 && bytes().some((b) => b > 0x7f)) return false; } }
    return true;
  };
  const certOk = (hex) => {
    try {
      if (!ASN1HEX.isASN1HEX(hex) || parseInt(hex.substr(0, 2), 16) !== SEQ || ASN1HEX.getVidx(hex, 0) + ASN1HEX.getVblen(hex, 0) * 2 !== hex.length) return false;
      const top = kids(hex, 0); if (!top || top.length !== 3 || !is(top[0], SEQ) || !algOk(hex, top[1]) || !bitOk(hex, top[2])) return false;
      const t = kids(hex, top[0].idx); if (!t) return false; let n = 0;
      if (is(t[n], 0xa0)) n++;
      if (!is(t[n++], INT) || !algOk(hex, t[n++]) || !nameOk(hex, t[n++])) return false;
      const val = t[n++]; if (!is(val, SEQ)) return false; const vk = kids(hex, val.idx); if (!vk || vk.length !== 2 || !vk.every((x) => x.tag === 0x17 || x.tag === 0x18)) return false;
      if (!nameOk(hex, t[n++])) return false;
      const spki = t[n++]; if (!is(spki, SEQ)) return false; const sk = kids(hex, spki.idx); if (!sk || sk.length !== 2 || !algOk(hex, sk[0]) || !bitOk(hex, sk[1])) return false;
      for (; n < t.length; n++) {
        if (t[n].tag === 0x81 || t[n].tag === 0x82) continue;
        if (t[n].tag !== 0xa3) return false;
        const wrap = kids(hex, t[n].idx); if (!wrap || wrap.length !== 1 || !is(wrap[0], SEQ)) return false;
        const exts = kids(hex, wrap[0].idx); if (!exts) return false;
        for (const e of exts) { if (!is(e, SEQ)) return false; const ek = kids(hex, e.idx); if (!ek || ek.length < 2 || ek.length > 3 || !is(ek[0], OID) || !is(ek[ek.length - 1], OCT) || (ek.length === 3 && !is(ek[1], BOOL))) return false; }
      }
      return true;
    } catch { return false; }
  };
  const certFromHex = (hex) => {
    if (!certOk(hex)) throw new Error("certificate is not well-formed DER");
    const c = new X509(); c.readCertHex(hex);
    return c;
  };
  const b64Bytes = (s) => { const t = String(s).split("=")[0].replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, ""); return Uint8Array.from(atob(t.padEnd(Math.ceil(t.length / 4) * 4, "=")), (c) => c.charCodeAt(0)); };    // decodes like Buffer.from(s, "base64"), which the official library uses: url-safe letters accepted, stray characters skipped, decoding stops at "="
  // ECDSA through WebCrypto (fast, native). jsrsasign's own big-integer ECDSA takes ~150 ms a check, too slow for an Edge Function that checks three signatures per signed item.
  const spkiHexOf = (cert) => cert.getPublicKeyHex();
  const curveOf = (spkiHex) => { try { const alg = ASN1HEX.getTLVbyList(spkiHex, 0, [0]); const oids = ASN1HEX.getChildIdx(alg, 0).map((i) => ASN1HEX.getTLV(alg, i)); return oids.length === 2 && oids[0] === "06072a8648ce3d0201" ? CURVES[ASN1HEX.getV(oids[1], 0)] : undefined; } catch { return undefined; } };
  const hashOf = (alg) => { const m = /^SHA(1|256|384|512)with(ECDSA|RSA)/i.exec(String(alg)); return m ? ["SHA-" + m[1], m[2].toUpperCase()] : null; };
  /** Does derSigHex, made with `alg` (e.g. "SHA384withECDSA"), verify over the DER bytes tbsHex under the key spkiHex? EC keys natively, anything else (RSA) through jsrsasign. */
  const sigVerify = async (spkiHex, alg, tbsHex, derSigHex) => {
    const h = hashOf(alg); if (!h) return false;
    const curve = curveOf(spkiHex);
    if (curve && h[1] === "ECDSA") {
      try {
        const key = await crypto.subtle.importKey("spki", hexBytes(spkiHex), { name: "ECDSA", namedCurve: curve[0] }, false, ["verify"]);
        return await crypto.subtle.verify({ name: "ECDSA", hash: h[0] }, key, derSigToRaw(derSigHex, curve[1]), hexBytes(tbsHex));
      } catch (e) { if (!e || e.name !== "NotSupportedError") throw e; }          // some runtimes lack a curve/hash pair (Deno 2.1.4: P-384 with SHA-256): the slower pure-JS check gives the same answer
    }
    const sig = new KJUR.crypto.Signature({ alg: String(alg) }); sig.init(jsr.KEYUTIL.getKey(hextopem(spkiHex, "PUBLIC KEY"))); sig.updateHex(tbsHex); return sig.verify(derSigHex) === true;
  };
  /** A JWS (JOSE) ES256 signature is raw r||s over "header.payload"; the key must be a P-256 key. */
  const verifyEs256 = async (spkiHex, parts) => {
    const curve = curveOf(spkiHex); if (!curve || curve[0] !== "P-256") return false;
    const sig = b64uBytes(parts[2]); if (sig.length !== 64) return false;
    const key = await crypto.subtle.importKey("spki", hexBytes(spkiHex), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(parts[0] + "." + parts[1]));
  };
  const certSig = (cert) => { const top = ASN1HEX.getChildIdx(cert.hex, 0); return { tbs: ASN1HEX.getTLV(cert.hex, top[0]), alg: cert.getSignatureAlgorithmField(), sig: ASN1HEX.getV(cert.hex, top[2]).slice(2) }; };       // slice(2): the BIT STRING's unused-bits byte
  const signedBy = async (cert, issuer) => { try { if (cert.getIssuerHex() !== issuer.getSubjectHex()) return false; const c = certSig(cert); return (await sigVerify(spkiHexOf(issuer), c.alg, c.tbs, c.sig)) === true; } catch { return false; } };
  const within = (cert, at) => { const nb = parseTime(cert.getNotBefore()).getTime(), na = parseTime(cert.getNotAfter()).getTime(); return nb <= at.getTime() + MAX_SKEW && na >= at.getTime() - MAX_SKEW; };
  const marker = (cert, oid) => { try { return cert.getExtInfo(oid) !== undefined; } catch { return false; } };
  const isCa = (cert) => { try { return cert.getExtBasicConstraints()?.cA === true; } catch { return false; } };

  class SignedDataVerifier {
    constructor(rootsDer, enableOnlineChecks, environment, bundleId, appAppleId) {
      if (environment !== Environment.PRODUCTION && environment !== Environment.SANDBOX) throw new Error("environment not supported");
      if (environment === Environment.PRODUCTION && appAppleId === undefined) throw new Error("appAppleId is required when the environment is Production");
      this.roots = rootsDer.map((d) => certFromHex(bytesToHex(d)));
      this.online = !!enableOnlineChecks; this.environment = environment; this.bundleId = bundleId; this.appAppleId = appAppleId; this.cache = new Map();
    }

    async verifyAndDecodeTransaction(jws) {
      const p = await this.verifyJWT(jws);
      if (p.bundleId !== this.bundleId) throw fail("INVALID_APP_IDENTIFIER");
      if (p.environment !== this.environment) throw fail("INVALID_ENVIRONMENT");
      return p;
    }
    async verifyAndDecodeRenewalInfo(jws) {
      const p = await this.verifyJWT(jws);
      if (p.environment !== this.environment) throw fail("INVALID_ENVIRONMENT");
      return p;
    }
    async verifyAndDecodeNotification(jws) {
      const p = await this.verifyJWT(jws);
      const d = p.data ?? p.summary ?? p.appData ?? null;
      if (!d) throw fail("INVALID_APP_IDENTIFIER");                                // a notification that names no app cannot be ours
      if (d.bundleId !== this.bundleId || (this.environment === Environment.PRODUCTION && d.appAppleId !== this.appAppleId)) throw fail("INVALID_APP_IDENTIFIER");
      if (d.environment !== this.environment) throw fail("INVALID_ENVIRONMENT");
      return p;
    }

    async verifyJWT(jws) {
      // The order and the status of each failure follow the official library, so that both give the same answer: an unreadable payload is FAILURE; an unreadable header, a chain that is not
      // exactly three certificates, or a damaged certificate is INVALID_CERTIFICATE; everything after that (chain, signature) is VERIFICATION_FAILURE or a certificate-status failure.
      const parts = String(jws).split(".");
      let header, payload;
      try { if (parts.length !== 3) throw new Error("not a JWS"); header = b64uJson(parts[0]); payload = b64uJson(parts[1]); } catch (e) { throw fail("VERIFICATION_FAILURE", e); }     // jsonwebtoken.decode fails
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !header || typeof header !== "object") throw fail("FAILURE");
      let leaf, inter;
      try {
        const chain = header?.x5c ?? [];
        if (!Array.isArray(chain) || chain.length !== 3) throw new Error("the chain must be leaf, intermediate and root");
        leaf = certFromHex(bytesToHex(b64Bytes(chain[0]))); inter = certFromHex(bytesToHex(b64Bytes(chain[1])));
      } catch (e) { throw fail("INVALID_CERTIFICATE", e); }
      try {
        const at = this.online ? new Date() : (payload.signedDate === undefined ? new Date() : new Date(payload.signedDate));
        const leafKey = await this.verifyChain(leaf, inter, at);
        if (header.alg !== "ES256" || (await verifyEs256(leafKey, parts)) !== true) throw fail("VERIFICATION_FAILURE");
        return payload;
      } catch (e) { throw e instanceof VerificationException ? e : fail("VERIFICATION_FAILURE", e); }
    }

    async verifyChain(leaf, inter, at) {
      const key = leaf.hex + inter.hex;
      if (this.online) { const hit = this.cache.get(key); if (hit && hit.until > Date.now()) return hit.pub; }
      let root = null; for (const r of this.roots) if (await signedBy(inter, r)) { root = r; break; }
      if (!root || !(await signedBy(leaf, inter)) || !isCa(inter) || !marker(leaf, LEAF_MARKER) || !marker(inter, INTER_MARKER)) throw fail("VERIFICATION_FAILURE");
      for (const c of [leaf, inter, root]) if (!within(c, at)) throw fail("INVALID_CERTIFICATE");
      if (this.online) {                                                                                                  // both answers are awaited (no request left running); a definite refusal outranks "try again later"
        const rs = await Promise.allSettled([this.ocsp(leaf, inter), this.ocsp(inter, root)]);
        const bad = rs.filter((r) => r.status === "rejected").map((r) => r.reason);
        const hard = bad.find((e) => !(e instanceof VerificationException) || e.status !== VerificationStatus.RETRYABLE_VERIFICATION_FAILURE);
        if (hard || bad.length) throw hard ?? bad[0];
      }
      const pub = spkiHexOf(leaf);
      if (this.online) { this.cache.set(key, { pub, until: Date.now() + CACHE_MS }); if (this.cache.size > CACHE_MAX) for (const [k, v] of this.cache) if (v.until < Date.now()) this.cache.delete(k); }
      return pub;
    }

    /** For runtime and sandbox checks: is the certificate (DER) "good" according to the OCSP responder in its own AIA extension? Resolves when good; throws a VerificationException otherwise. */
    async checkCertificateStatus(certDer, issuerDer) { return this.ocsp(certFromHex(bytesToHex(certDer)), certFromHex(bytesToHex(issuerDer))); }

    /** Is `cert` still good, according to the responder named in its own Authority Information Access extension? */
    async ocsp(cert, issuer) {
      let url; try { url = cert.getExtAIAInfo()?.ocsp?.[0]; } catch { url = undefined; }
      if (!url || !/^https?:\/\//i.test(url)) throw fail("INVALID_CERTIFICATE");
      const pem = (c) => hextopem(c.hex, "CERTIFICATE");
      const req = new KJUR.asn1.ocsp.OCSPRequest({ reqList: [{ issuerCert: pem(issuer), subjectCert: pem(cert), alg: "sha256" }] });
      let body;
      try {
        const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/ocsp-request" }, body: Uint8Array.from(req.getEncodedHex().match(/../g), (h) => parseInt(h, 16)), signal: AbortSignal.timeout(OCSP_TIMEOUT_MS) });
        if (!r.ok) { try { await r.body?.cancel(); } catch { /* the connection is released either way */ } throw fail("RETRYABLE_VERIFICATION_FAILURE"); }     // release the connection: a leaked response body holds a socket
        body = new Uint8Array(await r.arrayBuffer());
      } catch (e) { throw e instanceof VerificationException ? e : fail("RETRYABLE_VERIFICATION_FAILURE", e); }     // network error, timeout: try again later, never "valid"
      const hex = bytesToHex(body), parsed = new KJUR.asn1.ocsp.OCSPParser().getOCSPResponse(hex);
      // who signed the answer: the issuer itself, or a certificate it supplied (matched by key hash or name)
      const candidates = [issuer, ...(parsed.certs ?? []).map(certFromHex)];
      let signer = null;
      if (parsed.respid?.key) { for (const c of candidates) if ((await sha1Hex(c.getSPKIValue())) === parsed.respid.key) signer = c; }
      else if (parsed.respid?.name) { for (const c of candidates) if (c.getSubject().str === parsed.respid.name.str) signer = c; }
      if (!signer) throw fail("FAILURE");
      if (signer.hex !== issuer.hex) {                                                                           // a delegated responder: issued by the issuer, with the OCSP-signing purpose, currently valid
        if (!(await signedBy(signer, issuer))) throw fail("INVALID_CERTIFICATE");
        let eku; try { eku = signer.getExtExtKeyUsage()?.array ?? []; } catch { eku = []; }
        if (!eku.includes("ocspSigning")) throw fail("INVALID_CERTIFICATE");
        if (!within(signer, new Date())) throw fail("INVALID_CERTIFICATE");
      }
      const alg = String(parsed.alg ?? "");
      if (!/^SHA(256|384|512)with(ECDSA|RSA)$/i.test(alg)) throw fail("FAILURE");
      const tbs = ASN1HEX.getTLVbyList(hex, 0, [1, 0, 1, 0, 0]);
      let sigOk = false; try { sigOk = (await sigVerify(spkiHexOf(signer), alg, tbs, parsed.sighex)) === true; } catch { sigOk = false; }
      if (!sigOk) throw fail("FAILURE");
      const want = new KJUR.asn1.ocsp.CertID().getParamByCerts(pem(issuer), pem(cert), "sha256");
      for (const one of parsed.array ?? []) {
        const id = one.certid; if (!(id && id.alg === want.alg && id.issname === want.issname && id.isskey === want.isskey && id.sbjsn === want.sbjsn)) continue;
        const issued = parseTime(one.thisupdate).getTime(), next = parseTime(one.nextupdate).getTime(), now = Date.now();
        if (one.status?.status !== "good" || !(issued - MAX_SKEW <= now) || !(next >= now - MAX_SKEW)) throw fail("FAILURE");     // revoked, unknown, not yet valid, or stale (also when a date cannot be read)
        return;
      }
      throw fail("FAILURE");
    }
  }
  return { SignedDataVerifier, VerificationException, VerificationStatus, Environment };
}
