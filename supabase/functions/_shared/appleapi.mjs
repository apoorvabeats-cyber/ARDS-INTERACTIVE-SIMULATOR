// App Store Server API reads, with every signed value verified before it is used. Pure JavaScript with injected dependencies (like payflow.mjs).
//   get(path) -> { ok, status, data, env }     the HTTP call (our own credentials, TLS); env is the host that answered ("Production" | "Sandbox")
//   verifier                                    makeAppleVerifier(...) from applejws.mjs
// Nothing from a response is used unless its JWS passed verification AND names the transaction we asked about.
import { AppleVerifyError } from "./appleerror.mjs";
import { kindOf } from "./providererr.mjs";

/**
 * What Apple's answer means. A transaction Apple does not have is `null` (HTTP 404, and only that). Everything else that is not a good answer is an ERROR the caller must not read as "no such transaction":
 *   no credentials -> not_configured (503 to the caller)        401 / 403 -> provider_auth_failed (our credentials are refused; not retryable until fixed)
 *   429 -> rate_limited (retryable)                              5xx, network error, timeout -> provider_unavailable (retryable)
 *   another 4xx -> provider_rejected (not retryable)             a 2xx without the signed value we need, or not JSON -> malformed_response (verification failure)
 * No access is ever granted from any of these.
 */
export function appleProviderError(r) {
  const kind = kindOf(r);
  if (kind === "ok") return null;
  if (kind === "not_configured") return new AppleVerifyError("not_configured:credentials");
  if (kind === "not_found") return null;                                   // callers treat "not found" as null BEFORE asking for an error
  if (kind === "auth_failed") return new AppleVerifyError("provider_auth_failed");
  if (kind === "rate_limited") return new AppleVerifyError("rate_limited", { retryable: true });
  if (kind === "unavailable" || kind === "timeout") return new AppleVerifyError("provider_unavailable", { retryable: true });
  if (kind === "malformed") return new AppleVerifyError("malformed_response");
  return new AppleVerifyError("provider_rejected");
}

export function makeAppleApi({ get, verifier }) {
  /** One GET, classified: returns { data } on success, null on 404 (Apple does not have it), throws AppleVerifyError otherwise. */
  async function read(path) {
    const r = await get(path);
    if (kindOf(r) === "not_found") return null;
    const err = appleProviderError(r); if (err) throw err;
    if (!r.data || typeof r.data !== "object") throw new AppleVerifyError("malformed_response");
    return r;
  }
  const sameEnv = (host, jwsEnv) => { if (host && host !== jwsEnv) throw new AppleVerifyError("wrong_environment"); };      // the host that answered and the signed environment must agree

  /** The one transaction with this exact id, verified. null when Apple does not have it. */
  async function transaction(transactionId) {
    const t = await read("/inApps/v1/transactions/" + encodeURIComponent(transactionId));
    if (!t) return null;
    if (typeof t.data.signedTransactionInfo !== "string") throw new AppleVerifyError("malformed_response");
    const v = await verifier.transaction(t.data?.signedTransactionInfo, { transactionId });
    sameEnv(t.env, v.env);
    return v.tx;
  }

  /** From any transaction id, the CURRENT state of its subscription: { tx, renewal, originalId, environment }, all verified. null when Apple does not know it. */
  async function current(transactionId) {
    const first = await transaction(transactionId);
    if (!first) return null;
    const originalId = String(first.originalTransactionId);
    const s = await read("/inApps/v1/subscriptions/" + encodeURIComponent(originalId));
    if (!s) return null;
    for (const g of s.data?.data ?? []) for (const l of g.lastTransactions ?? []) {
      if (String(l.originalTransactionId) !== originalId) continue;
      const v = await verifier.transaction(l.signedTransactionInfo, { originalTransactionId: originalId });
      sameEnv(s.env, v.env);
      const r = l.signedRenewalInfo ? await verifier.renewal(l.signedRenewalInfo, { originalTransactionId: originalId }) : null;
      return { tx: v.tx, renewal: r ? r.renewal : null, originalId, environment: v.env };
    }
    return null;
  }

  /** Apple's notification, verified (outer and inner). Throws AppleVerifyError. */
  const verifyNotification = (signedPayload) => verifier.notification(signedPayload);

  return { transaction, current, verifyNotification };
}
