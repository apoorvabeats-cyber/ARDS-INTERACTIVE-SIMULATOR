// Apple App Store signed data (JWS): cryptographic verification. Pure JavaScript with the official library injected, so the Edge Functions and the tests run the SAME code.
//
// What Apple documents, and what this module does about each point (the verification itself is Apple's official library, @apple/app-store-server-library, SignedDataVerifier):
//   * the JWS header carries an x5c chain (leaf, intermediate, root). The chain must be exactly that length, must lead to a root WE trust (Apple Root CA - G3, pinned below), the leaf and
//     intermediate must carry Apple's marker extensions, every certificate must be valid at the checked time, and the JWS signature must verify with the leaf's key;
//   * bundleId must be ours; appAppleId must be ours in Production; the environment must be the one the verifier was built for (the library skips signature checks for the Xcode and
//     LocalTesting environments, so those are refused here and no verifier is ever built for them);
//   * with online checks on (the production default) certificate revocation is checked with OCSP and expiry is judged NOW; with them off, expiry is judged at the payload's signedDate.
//     An OCSP failure is a RETRYABLE error: it is never treated as "valid".
// A decoded payload is never used before this check passes. Our own checks on top: transaction id and original transaction id must be the ones asked for.
//
// Apple Root CA - G3 (DER, base64). Its SHA-256 fingerprint is pinned below and checked at startup, so a swapped certificate is refused. The fingerprint is the value Apple publishes at
// https://www.apple.com/certificateauthority/ and was cross-checked against the copy in the open-source "app-store-server-api" package; the DER bytes themselves were not downloaded from apple.com.
export const APPLE_ROOT_CA_G3_SHA256 = "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";
export const APPLE_ROOT_CA_G3_DER_B64 =
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9v" +
  "dCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UE" +
  "CgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2" +
  "WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmlj" +
  "YXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqG" +
  "SM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxE" +
  "tX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNC" +
  "MEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P" +
  "AQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3m" +
  "eoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkL" +
  "F1vLUagM6BgD56KyKA==";

import { AppleVerifyError } from "./appleerror.mjs";
import { makeChainGuard } from "./applechain.mjs";
import { strictBase64url } from "./applex509.mjs";
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function sha256Colon(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}
const LABEL = { VERIFICATION_FAILURE: "signature_or_chain_invalid", INVALID_APP_IDENTIFIER: "wrong_app", INVALID_ENVIRONMENT: "wrong_environment", INVALID_CHAIN_LENGTH: "bad_chain_length", INVALID_CERTIFICATE: "bad_certificate", FAILURE: "certificate_status_failed" };

/**
 * Can the official library run in THIS runtime? It needs several node:crypto X509Certificate members that Deno 2.1.4 (the version Supabase's hosted Edge Runtime is compatible with)
 * does not implement; there every verification would fail closed. Returns { ok, missing } and never throws. X509Certificate: the class from node:crypto. der: a certificate to try it on.
 */
export function probeX509(X509Certificate, der) {
  const missing = [];
  let cert;
  try { cert = new X509Certificate(der); } catch { return { ok: false, missing: ["constructor"] }; }
  const attempt = (name, fn) => { try { const r = fn(); if (r === undefined) missing.push(name); } catch { missing.push(name); } };
  attempt("raw", () => cert.raw); attempt("toString", () => cert.toString()); attempt("infoAccess", () => cert.infoAccess ?? ""); attempt("publicKey", () => cert.publicKey);
  attempt("verify", () => cert.verify(cert.publicKey));                       // the root is self-signed: this is true
  attempt("checkIssued", () => cert.checkIssued(cert));
  return { ok: missing.length === 0, missing };
}

/**
 * Picks the implementation to verify with: Apple's official library when this runtime can run it, otherwise the pure-JS equivalent (applepure.mjs). Neither usable -> the function says
 * "not configured" (503) and verifies nothing; it never skips a check. Returns { lib, backend, missing }.
 */
export function chooseAppleLib({ official, pure, X509Certificate, der }) {
  const probe = probeX509(X509Certificate, der);
  if (probe.ok && official) return { lib: official, backend: "official", missing: [] };
  if (pure) return { lib: pure, backend: "pure", missing: probe.missing };
  throw new AppleVerifyError("not_configured:runtime_unsupported:" + probe.missing.join("+"));
}

/**
 * Which Apple environments this deployment accepts, decided by the DATABASE's store mode and checked against the APPLE_ENVIRONMENTS setting. The setting can only confirm the policy, never widen it.
 *   production (default; also what a missing / unreadable mode means): exactly "Production". A list with Sandbox in it stops the function (not configured): Sandbox never silently grants in production.
 *   staging: exactly "Sandbox".
 * Unset means the mode's own value. Unknown names, empty lists and Xcode / LocalTesting are refused. Returns the list to hand to makeAppleVerifier, or throws AppleVerifyError("not_configured:...").
 */
export function appleEnvironmentPolicy(raw, mode) {
  const want = mode === "staging" ? "Sandbox" : "Production";
  const list = String(raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!list.length) return [want];
  for (const n of list) if (n !== "Production" && n !== "Sandbox") throw new AppleVerifyError("not_configured:environment_invalid");
  const set = [...new Set(list)];
  if (set.length !== 1 || set[0] !== want) throw new AppleVerifyError("not_configured:environment_policy_" + (mode === "staging" ? "staging" : "production"));
  return set;
}

/**
 * lib: { SignedDataVerifier, VerificationException, VerificationStatus, Environment } from @apple/app-store-server-library.
 * environments: any of "Production", "Sandbox". Production needs appAppleId.
 * rootsDer / trustedSha256: the trusted root(s). The defaults are Apple Root CA - G3 and its pinned fingerprint; tests pass their own test root.
 */
export async function makeAppleVerifier({ lib, bundleId, appAppleId = /** @type {string | number | undefined} */ (undefined), environments = ["Production"], rootsDer = /** @type {Uint8Array[] | undefined} */ (undefined), trustedSha256 = [APPLE_ROOT_CA_G3_SHA256], onlineChecks = true, jsr = /** @type {any} */ (undefined), fetchFn = /** @type {any} */ (undefined), now = /** @type {any} */ (undefined), policy = /** @type {any} */ (undefined) }) {
  if (!bundleId) throw new AppleVerifyError("not_configured:bundle_id");
  if (!jsr) throw new AppleVerifyError("not_configured:chain_guard");                                                                          // the chain and certificate-status guard (applechain.mjs) always runs: no jsrsasign, no verification
  const roots = rootsDer ?? [fromB64(APPLE_ROOT_CA_G3_DER_B64)];
  for (const r of roots) if (!trustedSha256.includes(await sha256Colon(r))) throw new AppleVerifyError("untrusted_root_certificate");          // a swapped or corrupted root stops the function
  // Both backends are built with their OWN online checks OFF. Certificate status (OCSP), its freshness, chain policy and strict base64url are decided by this guard, once, for either backend.
  const guard = makeChainGuard(jsr, { roots, online: !!onlineChecks, ...(fetchFn ? { fetchFn } : {}), ...(now ? { now } : {}), ...(policy ? { policy } : {}) });
  const verifiers = [];
  for (const name of environments) {
    if (name !== "Production" && name !== "Sandbox") throw new AppleVerifyError("environment_not_allowed:" + name);                          // Xcode / LocalTesting skip signature checks: never allowed
    if (name === "Production" && (appAppleId === undefined || appAppleId === null || appAppleId === "")) throw new AppleVerifyError("not_configured:app_apple_id");
    verifiers.push({ name, sdv: new lib.SignedDataVerifier(roots, false, name === "Production" ? lib.Environment.PRODUCTION : lib.Environment.SANDBOX, bundleId, name === "Production" ? Number(appAppleId) : undefined) });
  }
  if (!verifiers.length) throw new AppleVerifyError("not_configured:environments");

  const asError = (e) => {
    if (e instanceof AppleVerifyError) return e;
    const status = e && typeof e.status === "number" ? lib.VerificationStatus[e.status] : null;
    if (status === "RETRYABLE_VERIFICATION_FAILURE") return new AppleVerifyError("verification_unavailable", { retryable: true, cause: e });      // OCSP unreachable: try again later, never trust
    return new AppleVerifyError(LABEL[status] ?? "verification_failed", { cause: e });
  };
  const weight = (c) => (c === "wrong_environment" || c === "wrong_app" ? 1 : 2);                                                                // report the most telling failure when every environment says no
  const strictSignature = (jws) => { if (typeof jws !== "string" || jws.split(".").length !== 3 || strictBase64url(jws.split(".")[2]) === null) throw new AppleVerifyError(typeof jws === "string" && jws.split(".").length === 3 ? "signature_or_chain_invalid" : "malformed"); };
  async function each(fn, jws) {
    strictSignature(jws);                                                                                                                  // F4: the signature segment must be strict base64url, for either backend
    let worst = null;
    for (const v of verifiers) {
      let r;
      try { r = { value: await fn(v.sdv), env: v.name, sdv: v.sdv }; }
      catch (e) { const err = asError(e); if (err.retryable) throw err; if (!worst || weight(err.code) > weight(worst.code)) worst = err; continue; }
      await guard.check(jws);                                                                                                              // chain policy + certificate status, after the backend accepted: a forged value never causes a network call
      return r;
    }
    throw worst;
  }
  const idOk = (s) => typeof s === "string" || typeof s === "number" ? String(s).length > 0 : false;
  const checkTx = (tx) => { if (!tx || !idOk(tx.transactionId) || !idOk(tx.originalTransactionId)) throw new AppleVerifyError("transaction_ids_missing"); return tx; };

  return {
    environments: verifiers.map((v) => v.name),
    guard,                                                                                                                                  // exposed for tests (clearCache, cacheSize)
    /** A signed transaction (from Apple's API, or inside a notification). Returns { tx, env }. */
    async transaction(jws, { transactionId, originalTransactionId } = {}) {
      if (typeof jws !== "string" || jws.split(".").length !== 3) throw new AppleVerifyError("malformed");
      const r = await each((s) => s.verifyAndDecodeTransaction(jws), jws);
      checkTx(r.value);
      if (transactionId !== undefined && String(r.value.transactionId) !== String(transactionId)) throw new AppleVerifyError("transaction_id_mismatch");
      if (originalTransactionId !== undefined && String(r.value.originalTransactionId) !== String(originalTransactionId)) throw new AppleVerifyError("original_transaction_id_mismatch");
      return { tx: r.value, env: r.env };
    },
    async renewal(jws, { originalTransactionId } = {}) {
      if (typeof jws !== "string" || jws.split(".").length !== 3) throw new AppleVerifyError("malformed");
      const r = await each((s) => s.verifyAndDecodeRenewalInfo(jws), jws);
      if (originalTransactionId !== undefined && r.value.originalTransactionId !== undefined && String(r.value.originalTransactionId) !== String(originalTransactionId)) throw new AppleVerifyError("original_transaction_id_mismatch");
      return { renewal: r.value, env: r.env };
    },
    /** App Store Server Notification V2: the outer signedPayload AND the signed transaction / renewal inside it are each verified, by the verifier of the environment that accepted the outer one. */
    async notification(signedPayload) {
      if (typeof signedPayload !== "string" || signedPayload.split(".").length !== 3) throw new AppleVerifyError("malformed");
      const o = await each((s) => s.verifyAndDecodeNotification(signedPayload), signedPayload);
      const n = o.value;
      if (!n.notificationUUID || !n.notificationType) throw new AppleVerifyError("malformed");
      let tx = null, renewal = null;
      try {
        if (n.data && n.data.signedTransactionInfo) { strictSignature(n.data.signedTransactionInfo); tx = checkTx(await o.sdv.verifyAndDecodeTransaction(n.data.signedTransactionInfo)); await guard.check(n.data.signedTransactionInfo); }
        if (n.data && n.data.signedRenewalInfo) { strictSignature(n.data.signedRenewalInfo); renewal = await o.sdv.verifyAndDecodeRenewalInfo(n.data.signedRenewalInfo); await guard.check(n.data.signedRenewalInfo); }
      } catch (e) { throw asError(e); }
      if (tx && renewal && renewal.originalTransactionId !== undefined && String(renewal.originalTransactionId) !== String(tx.originalTransactionId)) throw new AppleVerifyError("original_transaction_id_mismatch");
      return { notificationUUID: String(n.notificationUUID), notificationType: n.notificationType, subtype: n.subtype ?? null, signedDateMs: Number(n.signedDate), environment: o.env, tx, renewal };
    },
  };
}
