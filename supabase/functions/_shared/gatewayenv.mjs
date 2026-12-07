// Razorpay test/live isolation, server side (owner decision D3; design in security-review/09-razorpay-isolation-risk.md section 9.4).
// The key MODE is read from the key the server actually holds (rzp_live_... or rzp_test_...), never from a setting, and compared by the DATABASE
// (ccu_gateway_env_check) with what the database declares itself to be (ccu_deployment.store_mode: production needs live, staging needs test).
// Anything unknown, mismatched or unreadable is refused: no call to Razorpay, no order, no settlement. There is no fallback.
// Pure functions only (no network, no environment access), so they run unchanged in Node tests and in the Edge Functions.

/** "live" | "test" | null. Anything that is not exactly a Razorpay key id of one of the two modes is null (and therefore refused). */
export const razorpayKeyMode = (keyId) => { const m = /^rzp_(live|test)_[A-Za-z0-9]{6,}$/.exec(String(keyId ?? "")); return m ? m[1] : null; };

export const GATEWAY_ENV_ERRORS = ["gateway_environment_unknown", "gateway_environment_mismatch", "gateway_environment_unverified"];

/** A thrown refusal for paths that cannot return a response (the webhook: the delivery is NOT acknowledged, so Razorpay retries it later). */
export class GatewayEnvError extends Error { constructor(code) { super(code); this.name = "GatewayEnvError"; this.code = code; this.status = 503; this.retryable = false; } }

/**
 * Returns check(actor): { ok: true, keyMode, environment } or { ok: false, error }.
 *   rpc: deps.rpc.   keyModeOf: "live" | "test" | () => "live" | "test" | null (the server derives it from its Razorpay key).
 * An unreadable answer, a database error and a malformed answer are all "gateway_environment_unverified": refused.
 */
export function gatewayEnvChecker(rpc, keyModeOf, defaultActor = "system") {
  return async function check(actor) {
    const keyMode = typeof keyModeOf === "function" ? keyModeOf() : keyModeOf;
    if (keyMode !== "live" && keyMode !== "test") return { ok: false, error: "gateway_environment_unknown" };
    let r;
    try { r = await rpc("ccu_gateway_env_check", { p_key_mode: keyMode, p_actor: actor || defaultActor }); }
    catch { return { ok: false, error: "gateway_environment_unverified" }; }
    if (r && r.ok === true && r.key_mode === keyMode && (r.environment === "Production" || r.environment === "Test")) return { ok: true, keyMode, environment: r.environment };
    return { ok: false, error: GATEWAY_ENV_ERRORS.includes(r?.error) ? r.error : "gateway_environment_unverified" };
  };
}

/** The 503 answer for a refusal. Never contains a key, a mode or a project name. */
export const gatewayEnvRefusal = (c) => ({ status: 503, body: { error: c.error } });

/**
 * A provider whose every call is checked first. A refused call never reaches Razorpay and answers like an unavailable gateway that must not be retried
 * (kind "environment_mismatch"), so callers that only read the provider (cancel, reconcile, admin actions) cannot act on the wrong environment either.
 */
export function guardedProvider(provider, check) {
  const refuse = (c) => ({ ok: false, status: 503, data: { error: c.error }, kind: "environment_mismatch", retryable: false });
  return {
    get: async (path) => { const c = await check(); return c.ok ? provider.get(path) : refuse(c); },
    post: async (path, body) => { const c = await check(); return c.ok ? provider.post(path, body) : refuse(c); },
  };
}
