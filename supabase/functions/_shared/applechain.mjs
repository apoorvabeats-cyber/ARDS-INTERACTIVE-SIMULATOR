// What runs for EVERY Apple verification, whichever backend (Apple's official library or the pure-JS equivalent) checked the chain and the signature:
//   1. the signature segment must be strict base64url (no standard alphabet, no padding, no stray characters, canonical bits);
//   2. the chain policy: exactly leaf, intermediate, pinned root; the intermediate is a CA that may sign certificates (basicConstraints CA, keyUsage keyCertSign); the leaf is not a CA and, when it
//      has a keyUsage, may sign (digitalSignature); each certificate is issued by the next; validity is judged NOW (when revocation checks are on);
//   3. certificate status (OCSP) for the leaf and the intermediate, with ONE freshness policy (OCSP_POLICY), independent of how either backend treats freshness internally.
// The libraries are built with their own online checks OFF, so this module is the only place revocation is decided: the same code, the same clock, the same answers on both backends.
//
// The decision is: access is never granted unless the status of both certificates is established "good" by a fresh, correctly signed, correctly addressed answer from an authorised responder.
// Unreachable responder / HTTP error / timeout: RETRYABLE (nothing granted, the sender retries). Everything else that is not "good" now: a definite refusal.
import { AppleVerifyError } from "./appleerror.mjs";
import { makeX509Kit, LEAF_MARKER, INTER_MARKER, MAX_SKEW, bytesToHex, b64uJson, sha1Hex, parseTime, strictBase64url } from "./applex509.mjs";

/** The single policy. skewMs: tolerated clock difference, each way, for every time comparison. cacheMaxMs: the longest a "good" verdict is reused (a revoked certificate is therefore noticed within this
 *  time plus the responder's own update lag, never instantly). maxBodyBytes: an OCSP answer larger than this is refused unparsed. timeoutMs: per request. */
export const OCSP_POLICY = Object.freeze({ skewMs: MAX_SKEW, timeoutMs: 10_000, maxBodyBytes: 64 * 1024, cacheMaxMs: 5 * 60 * 1000, cacheEntries: 32 });

/** Is this OCSP answer current? thisUpdate may be at most skew in the future; nextUpdate is REQUIRED and may be at most skew in the past; nextUpdate must not precede thisUpdate. Boundaries are inclusive. */
export function ocspFreshness({ thisUpdateMs, nextUpdateMs, nowMs, skewMs = OCSP_POLICY.skewMs }) {
  if (!Number.isFinite(thisUpdateMs)) return { ok: false, reason: "this_update_unreadable" };
  if (nextUpdateMs === undefined || nextUpdateMs === null) return { ok: false, reason: "next_update_missing" };
  if (!Number.isFinite(nextUpdateMs)) return { ok: false, reason: "next_update_unreadable" };
  if (nextUpdateMs < thisUpdateMs) return { ok: false, reason: "next_update_before_this_update" };
  if (thisUpdateMs > nowMs + skewMs) return { ok: false, reason: "future_dated" };
  if (nextUpdateMs < nowMs - skewMs) return { ok: false, reason: "expired" };
  return { ok: true };
}

const bad = (code, cause) => new AppleVerifyError(code, { cause });
const retry = (cause) => new AppleVerifyError("verification_unavailable", { retryable: true, cause });
const statusFail = (reason) => { const e = new AppleVerifyError("certificate_status_failed"); e.reason = reason; return e; };        // reason: a non-sensitive diagnostic word, never certificate or token contents

/**
 * jsrModule: jsrsasign. roots: the pinned trusted root certificates (DER). online: check certificate status and judge validity now. fetchFn / now: injectable for tests.
 * Returns { check(jws), clearCache(), cacheSize() }. check() resolves when the JWS's chain passes policy and (when online) both certificates are good; it throws AppleVerifyError otherwise.
 */
export function makeChainGuard(jsrModule, { roots, online = true, fetchFn = (...a) => fetch(...a), now = () => Date.now(), policy = OCSP_POLICY } = {}) {
  const k = makeX509Kit(jsrModule), { KJUR, ASN1HEX, hextopem, certFromHex, b64Bytes, spkiHexOf, sigVerify, signedBy, within, marker, isCa, keyUsage, basicConstraints } = k;
  const rootCerts = (roots ?? []).map((d) => certFromHex(bytesToHex(d)));
  if (!rootCerts.length) throw new AppleVerifyError("not_configured:roots");
  const cache = new Map(), structureOk = new Set();

  const parseChain = (jws) => {
    const parts = String(jws).split(".");
    if (parts.length !== 3) throw bad("malformed");
    let header; try { header = b64uJson(parts[0]); } catch (e) { throw bad("signature_or_chain_invalid", e); }
    const x5c = header && typeof header === "object" ? header.x5c : null;
    if (!Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((c) => typeof c === "string")) throw bad("bad_chain_length");
    let der; try { der = x5c.map((c) => b64Bytes(c)); } catch (e) { throw bad("bad_certificate", e); }
    let leaf, inter, root; try { [leaf, inter, root] = der.map((d) => certFromHex(bytesToHex(d))); } catch (e) { throw bad("bad_certificate", e); }
    return { parts, leaf, inter, root };
  };

  async function policyCheck({ leaf, inter, root }) {
    const trusted = rootCerts.find((r) => r.hex === root.hex);                                       // the chain's own root must BE a pinned one: no other structure is accepted
    if (!trusted) throw bad("signature_or_chain_invalid");
    const sk = leaf.hex + inter.hex + root.hex;
    if (!structureOk.has(sk)) {                                                                        // structure is a fact about three immutable certificates: checked once, remembered (never time-dependent)
      if (!(await signedBy(inter, trusted)) || !(await signedBy(leaf, inter))) throw bad("signature_or_chain_invalid");
      if (!isCa(inter) || !marker(inter, INTER_MARKER) || !marker(leaf, LEAF_MARKER)) throw bad("signature_or_chain_invalid");
      let leafBc, leafKu; try { leafBc = basicConstraints(leaf); leafKu = keyUsage(leaf); } catch (e) { throw bad("bad_certificate", e); }
      if (leafBc?.cA === true) throw bad("signature_or_chain_invalid");                                  // an end-entity signing certificate must not be a CA
      if (leafKu && !leafKu.includes("digitalSignature")) throw bad("signature_or_chain_invalid");
      structureOk.add(sk); if (structureOk.size > policy.cacheEntries) structureOk.delete(structureOk.values().next().value);
    }
    if (online) for (const c of [leaf, inter, trusted]) if (!within(c, new Date(now()))) throw bad("bad_certificate");
    return trusted;
  }

  /** The certificate status of `cert`, issued by `issuer`, from the responder in the certificate's own AIA. Resolves { thisUpdateMs, nextUpdateMs } when good and fresh. */
  async function ocsp(cert, issuer) {
    let url; try { url = cert.getExtAIAInfo()?.ocsp?.[0]; } catch { url = undefined; }
    if (!url || !/^https?:\/\//i.test(url)) throw bad("bad_certificate");
    const pem = (c) => hextopem(c.hex, "CERTIFICATE");
    const req = new KJUR.asn1.ocsp.OCSPRequest({ reqList: [{ issuerCert: pem(issuer), subjectCert: pem(cert), alg: "sha256" }] });
    let body;
    try {
      const r = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/ocsp-request" }, body: Uint8Array.from(req.getEncodedHex().match(/../g), (h) => parseInt(h, 16)), signal: AbortSignal.timeout(policy.timeoutMs) });
      if (!r.ok) { try { await r.body?.cancel(); } catch { /* released either way */ } throw retry(); }                  // HTTP error: unavailable, retryable
      const declared = Number(r.headers?.get?.("content-length"));
      if (Number.isFinite(declared) && declared > policy.maxBodyBytes) { try { await r.body?.cancel(); } catch { /* released */ } throw statusFail("response_too_large"); }
      body = await readCapped(r, policy.maxBodyBytes);
    } catch (e) { throw e instanceof AppleVerifyError ? e : retry(e); }                                       // network error, timeout, abort: retryable, never "valid"
    let parsed, hex;
    try { hex = bytesToHex(body); parsed = new KJUR.asn1.ocsp.OCSPParser().getOCSPResponse(hex); } catch { throw statusFail("malformed"); }
    if (parsed.resstatus === 2 || parsed.resstatus === 3) throw retry();                                          // responder says internalError / tryLater
    if (!parsed || (parsed.resstatus !== undefined && parsed.resstatus !== 0) || !Array.isArray(parsed.array)) throw statusFail("not_successful");
    // who signed the answer: the issuer itself, or a certificate supplied with it (matched by key hash or name) that the issuer authorised
    let candidates; try { candidates = [issuer, ...(parsed.certs ?? []).map(certFromHex)]; } catch { throw statusFail("malformed"); }
    let signer = null;
    if (parsed.respid?.key) { for (const c of candidates) if ((await sha1Hex(c.getSPKIValue())) === parsed.respid.key) signer = c; }
    else if (parsed.respid?.name) { for (const c of candidates) if (c.getSubject().str === parsed.respid.name.str) signer = c; }
    if (!signer) throw statusFail("responder_unknown");
    if (signer.hex !== issuer.hex) {
      if (!(await signedBy(signer, issuer))) throw statusFail("responder_not_authorised");
      let eku; try { eku = signer.getExtExtKeyUsage()?.array ?? []; } catch { eku = []; }
      if (!eku.includes("ocspSigning")) throw statusFail("responder_not_authorised");
      if (!within(signer, new Date(now()))) throw statusFail("responder_certificate_expired");
    }
    const alg = String(parsed.alg ?? "");
    if (!/^SHA(256|384|512)with(ECDSA|RSA)$/i.test(alg)) throw statusFail("signature_algorithm");
    let sigOk = false;
    try { sigOk = (await sigVerify(spkiHexOf(signer), alg, ASN1HEX.getTLVbyList(hex, 0, [1, 0, 1, 0, 0]), parsed.sighex)) === true; } catch { sigOk = false; }
    if (!sigOk) throw statusFail("signature_invalid");
    const want = new KJUR.asn1.ocsp.CertID().getParamByCerts(pem(issuer), pem(cert), "sha256");
    let result = null;
    for (const one of parsed.array) {
      const id = one.certid;
      if (!(id && id.alg === want.alg && id.issname === want.issname && id.isskey === want.isskey && id.sbjsn === want.sbjsn)) continue;           // another certificate's answer (serial or issuer differs)
      const thisUpdateMs = parseTime(one.thisupdate).getTime(), nextUpdateMs = one.nextupdate ? parseTime(one.nextupdate).getTime() : undefined;
      if (one.status?.status !== "good") throw statusFail(one.status?.status === "revoked" ? "revoked" : "unknown");
      const f = ocspFreshness({ thisUpdateMs, nextUpdateMs, nowMs: now(), skewMs: policy.skewMs });
      if (!f.ok) throw statusFail(f.reason);
      result = { thisUpdateMs, nextUpdateMs };
    }
    if (!result) throw statusFail("no_matching_response");
    return result;
  }

  return {
    async check(jws) {
      const { parts, leaf, inter, root } = parseChain(jws);
      if (strictBase64url(parts[2]) === null) throw bad("signature_or_chain_invalid");                    // F4: also enforced here so both backends refuse exactly the same encodings
      const trusted = await policyCheck({ leaf, inter, root });
      if (!online) return;
      const key = leaf.hex + inter.hex, hit = cache.get(key);
      if (hit && hit.until > now()) return;
      cache.delete(key);
      // both answers are awaited (no request is left running); a definite refusal outranks "try again later"
      const rs = await Promise.allSettled([ocsp(leaf, inter), ocsp(inter, trusted)]);
      const errs = rs.filter((r) => r.status === "rejected").map((r) => r.reason);
      if (errs.length) { const hard = errs.find((e) => !(e instanceof AppleVerifyError) || !e.retryable); throw hard instanceof AppleVerifyError ? hard : hard ? bad("certificate_status_failed", hard) : errs[0]; }
      // a good verdict is reused only until the EARLIEST of: the cache limit, the end of either response's validity, either certificate's end of validity. Failures and unknowns are never cached.
      const ends = [now() + policy.cacheMaxMs, rs[0].value.nextUpdateMs, rs[1].value.nextUpdateMs, parseTime(leaf.getNotAfter()).getTime(), parseTime(inter.getNotAfter()).getTime()];
      const until = Math.min(...ends);
      if (until > now()) {
        cache.set(key, { until });
        if (cache.size > policy.cacheEntries) for (const [kk, v] of cache) { if (v.until <= now() || cache.size > policy.cacheEntries) cache.delete(kk); }
      }
    },
    /** For sandbox / runtime checks: is this certificate (DER) good, fresh and correctly answered, according to the responder in its own AIA extension? Resolves { thisUpdateMs, nextUpdateMs } or throws. */
    async checkStatus(certDer, issuerDer) { return ocsp(certFromHex(bytesToHex(certDer)), certFromHex(bytesToHex(issuerDer))); },
    clearCache() { cache.clear(); },
    cacheSize() { return cache.size; },
  };
}

/** Reads a response body, refusing (fail closed) as soon as it passes `max` bytes. */
async function readCapped(r, max) {
  if (!r.body || typeof r.body.getReader !== "function") {
    const buf = new Uint8Array(await r.arrayBuffer()); if (buf.length > max) throw statusFail("response_too_large"); return buf;
  }
  const reader = r.body.getReader(), chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    total += value.length;
    if (total > max) { try { await reader.cancel(); } catch { /* released */ } throw statusFail("response_too_large"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total); let p = 0; for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}
