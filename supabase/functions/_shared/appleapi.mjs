// App Store Server API reads, with every signed value verified before it is used. Pure JavaScript with injected dependencies (like payflow.mjs).
//   get(path) -> { ok, status, data, env }     the HTTP call (our own credentials, TLS); env is the host that answered ("Production" | "Sandbox")
//   verifier                                    makeAppleVerifier(...) from applejws.mjs
// Nothing from a response is used unless its JWS passed verification AND names the transaction we asked about.
import { AppleVerifyError } from "./appleerror.mjs";

export function makeAppleApi({ get, verifier }) {
  const sameEnv = (host, jwsEnv) => { if (host && host !== jwsEnv) throw new AppleVerifyError("wrong_environment"); };      // the host that answered and the signed environment must agree

  /** The one transaction with this exact id, verified. null when Apple does not have it. */
  async function transaction(transactionId) {
    const t = await get("/inApps/v1/transactions/" + encodeURIComponent(transactionId));
    if (!t.ok) return null;
    const v = await verifier.transaction(t.data?.signedTransactionInfo, { transactionId });
    sameEnv(t.env, v.env);
    return v.tx;
  }

  /** From any transaction id, the CURRENT state of its subscription: { tx, renewal, originalId, environment }, all verified. null when Apple does not know it. */
  async function current(transactionId) {
    const first = await transaction(transactionId);
    if (!first) return null;
    const originalId = String(first.originalTransactionId);
    const s = await get("/inApps/v1/subscriptions/" + encodeURIComponent(originalId));
    if (!s.ok) return null;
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
