// Shared X.509 / ASN.1 building blocks for the pure-JavaScript Apple verification (applepure.mjs) and the revocation and chain-policy guard that runs for BOTH backends (applechain.mjs).
// Parsing is jsrsasign; signature checks are WebCrypto where the runtime has the curve, jsrsasign otherwise. Nothing here makes a trust decision on its own.

export const LEAF_MARKER = "1.2.840.113635.100.6.11.1", INTER_MARKER = "1.2.840.113635.100.6.2.1";     // Apple's marker extensions on the signing leaf and the intermediate
export const MAX_SKEW = 60000;                      // ONE clock-skew policy for every time check (certificate validity, OCSP thisUpdate / nextUpdate): 60 seconds each way
export const bytesToHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
export const b64uBytes = (s) => { const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(s).length / 4) * 4, "=")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
export const b64uJson = (s) => JSON.parse(new TextDecoder().decode(b64uBytes(s)));
export const sha1Hex = async (hex) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-1", Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)))));
export const parseTime = (s) => {                                         // "YYMMDDHHMMSSZ", "YYYYMMDDHHMMSSZ" or the same without Z
  let t = String(s).replace(/Z$/i, ""); if (t.length === 12) t = (Number(t.slice(0, 2)) < 50 ? "20" : "19") + t;
  const m = t.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/); if (!m) return new Date(NaN);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
};

export const CURVES = { "2a8648ce3d030107": ["P-256", 32], "2b81040022": ["P-384", 48], "2b81040023": ["P-521", 66] };
export const derSigToRaw = (hex, size) => {                                                                          // ECDSA-Sig-Value (SEQUENCE of two INTEGERS) -> r||s, each `size` bytes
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

const B64URL_CHARS = /^[A-Za-z0-9_-]+$/;
const toB64url = (u8) => { let s = ""; for (const c of u8) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
/** Strict base64url (RFC 4648 section 5, no padding, canonical): the URL-safe alphabet only, no "=", a length that can occur, and no non-zero unused bits. Returns the bytes, or null. */
export function strictBase64url(s) {
  if (typeof s !== "string" || !s.length || s.length > 4096 || !B64URL_CHARS.test(s) || s.length % 4 === 1) return null;
  let bytes;
  try { bytes = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0)); } catch { return null; }
  return toB64url(bytes) === s ? bytes : null;                                   // non-canonical encodings of the same bytes do not round-trip
}

/** jsrModule: the jsrsasign module (npm:jsrsasign@11). */
export function makeX509Kit(jsrModule) {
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
    const sig = strictBase64url(parts[2]); if (!sig || sig.length !== 64) return false;                            // strict base64url: the standard alphabet, padding and non-canonical bits are refused                            // strict base64url: the standard alphabet, padding and non-canonical bits are refused
    const key = await crypto.subtle.importKey("spki", hexBytes(spkiHex), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(parts[0] + "." + parts[1]));
  };
  const certSig = (cert) => { const top = ASN1HEX.getChildIdx(cert.hex, 0); return { tbs: ASN1HEX.getTLV(cert.hex, top[0]), alg: cert.getSignatureAlgorithmField(), sig: ASN1HEX.getV(cert.hex, top[2]).slice(2) }; };       // slice(2): the BIT STRING's unused-bits byte
  const signedBy = async (cert, issuer) => { try { if (cert.getIssuerHex() !== issuer.getSubjectHex()) return false; const c = certSig(cert); return (await sigVerify(spkiHexOf(issuer), c.alg, c.tbs, c.sig)) === true; } catch { return false; } };
  const within = (cert, at) => { const nb = parseTime(cert.getNotBefore()).getTime(), na = parseTime(cert.getNotAfter()).getTime(); return nb <= at.getTime() + MAX_SKEW && na >= at.getTime() - MAX_SKEW; };
  const marker = (cert, oid) => { try { return cert.getExtInfo(oid) !== undefined; } catch { return false; } };
  /** keyUsage as a list of names ("keyCertSign", "digitalSignature", ...), or null when the extension is absent. A damaged extension throws (the caller refuses). */
  const keyUsage = (cert) => { const e = cert.getExtKeyUsage?.(); if (!e) return null; const names = e.names ?? e.array ?? []; return Array.isArray(names) ? names : String(names).split(","); };
  const basicConstraints = (cert) => cert.getExtBasicConstraints?.() ?? null;
  /** A CA certificate, strictly: basicConstraints cA=TRUE AND keyUsage present and containing keyCertSign (RFC 5280 4.2.1.3 requires it for a certificate that signs certificates; the official library enforces it too). */
  const isCa = (cert) => { try { if (basicConstraints(cert)?.cA !== true) return false; const ku = keyUsage(cert); return !!ku && ku.includes("keyCertSign"); } catch { return false; } };
  return { jsr, X509, KJUR, ASN1HEX, hextopem, hexBytes, kids, certOk, certFromHex, b64Bytes, spkiHexOf, curveOf, sigVerify, verifyEs256, certSig, signedBy, within, marker, isCa, keyUsage, basicConstraints };
}
