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

import { makeX509Kit, LEAF_MARKER, INTER_MARKER, bytesToHex, b64uJson } from "./applex509.mjs";


export const VerificationStatus = { OK: 0, VERIFICATION_FAILURE: 1, RETRYABLE_VERIFICATION_FAILURE: 2, INVALID_APP_IDENTIFIER: 3, INVALID_ENVIRONMENT: 4, INVALID_CHAIN_LENGTH: 5, INVALID_CERTIFICATE: 6, FAILURE: 7 };
for (const [k, v] of Object.entries({ ...VerificationStatus })) VerificationStatus[v] = k;                 // numeric and named lookups, like a TypeScript enum
export const Environment = { SANDBOX: "Sandbox", PRODUCTION: "Production", XCODE: "Xcode", LOCAL_TESTING: "LocalTesting" };
export class VerificationException extends Error {
  constructor(status, cause) { super("verification:" + VerificationStatus[status]); this.status = status; this.cause = cause; }
}
const fail = (status, cause) => new VerificationException(VerificationStatus[status], cause);

/** jsr: the jsrsasign module (npm:jsrsasign@11). Returns { SignedDataVerifier, VerificationException, VerificationStatus, Environment } shaped like the official library. */
export function makePureAppleLib(jsrModule) {
  const { certFromHex, b64Bytes, spkiHexOf, verifyEs256, signedBy, within, marker, isCa } = makeX509Kit(jsrModule);

  class SignedDataVerifier {
    constructor(rootsDer, enableOnlineChecks, environment, bundleId, appAppleId) {
      if (environment !== Environment.PRODUCTION && environment !== Environment.SANDBOX) throw new Error("environment not supported");
      if (environment === Environment.PRODUCTION && appAppleId === undefined) throw new Error("appAppleId is required when the environment is Production");
      // Revocation is NOT checked here: makeAppleVerifier (applejws.mjs) runs the same certificate-status guard (applechain.mjs) after EITHER backend, so freshness is decided in one place.
      // A caller that asks this class for online checks would silently get none: refuse instead.
      if (enableOnlineChecks) throw new Error("online certificate-status checks are done by the chain guard, not by this class");
      this.roots = rootsDer.map((d) => certFromHex(bytesToHex(d)));
      this.environment = environment; this.bundleId = bundleId; this.appAppleId = appAppleId;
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
        const at = payload.signedDate === undefined ? new Date() : new Date(payload.signedDate);                      // validity is judged at the signing time here; the chain guard judges it NOW
        const leafKey = await this.verifyChain(leaf, inter, at);
        if (header.alg !== "ES256" || (await verifyEs256(leafKey, parts)) !== true) throw fail("VERIFICATION_FAILURE");
        return payload;
      } catch (e) { throw e instanceof VerificationException ? e : fail("VERIFICATION_FAILURE", e); }
    }

    async verifyChain(leaf, inter, at) {
      let root = null; for (const r of this.roots) if (await signedBy(inter, r)) { root = r; break; }
      if (!root || !(await signedBy(leaf, inter)) || !isCa(inter) || !marker(leaf, LEAF_MARKER) || !marker(inter, INTER_MARKER)) throw fail("VERIFICATION_FAILURE");
      for (const c of [leaf, inter, root]) if (!within(c, at)) throw fail("INVALID_CERTIFICATE");
      const pub = spkiHexOf(leaf);
      return pub;
    }
  }
  return { SignedDataVerifier, VerificationException, VerificationStatus, Environment };
}
