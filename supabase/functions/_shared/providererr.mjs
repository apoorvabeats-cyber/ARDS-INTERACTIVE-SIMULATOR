// How an outbound call to a provider (Razorpay, Google Play API, App Store Server API, Google token services) is made and judged.
//   * every call has a deadline (an AbortSignal); a call that exceeds it is a TIMEOUT: the outcome is UNKNOWN, so it is never treated as success and never as "not found";
//   * the answer is classified once, here, so every caller distinguishes: not found / authentication failure / rate limited / provider unavailable / timeout / rejected request / malformed answer;
//   * nothing is granted because a provider could not be reached: unreachable is retryable, and a retryable kind never means "no such thing".
// Pure JavaScript with the fetch function injected (tests use fakes; the Edge Functions use the real one).

/** Deadlines in milliseconds. A Supabase Edge Function has a wall-clock limit well above these; each is short enough that one slow provider cannot hold a request until the platform kills it. */
export const PROVIDER_TIMEOUT_MS = Object.freeze({ razorpay: 20_000, google: 15_000, googleToken: 10_000, apple: 15_000, mail: 10_000 });

/** kind: ok | not_found | auth_failed | rate_limited | unavailable | timeout | rejected | malformed | not_configured */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 404 || status === 410) return "not_found";
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 429) return "rate_limited";
  if (status === 408 || status >= 500 || status === 0 || !Number.isFinite(status)) return "unavailable";
  return "rejected";                                                  // another 4xx: the provider refused THIS request (invalid request); not a verdict about existence or credentials
}
/** A retryable kind means: the verdict could not be reached; try again later, change nothing. */
export const isRetryableKind = (kind) => kind === "unavailable" || kind === "timeout" || kind === "rate_limited";

/**
 * One HTTP call with a deadline. Never throws. Resolves { ok, status, data, kind, retryable, retryAfterMs? }.
 *   timeout / network error -> status 0, kind "timeout" | "unavailable", ok false, data null
 *   2xx with a body that is not JSON (json: true) -> ok false, kind "malformed"
 * The request body and headers (credentials) are never copied into the result.
 * @param {any} fetchFn @param {string} url @param {any} [init] @param {{ timeoutMs?: number, json?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, status: number, data: any, kind: string, retryable: boolean, retryAfterMs?: number }>}
 */
export async function providerFetch(fetchFn, url, init = {}, { timeoutMs, json = true } = {}) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : PROVIDER_TIMEOUT_MS.google;
  const ctl = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(Object.assign(new Error("deadline"), { name: "TimeoutError" })); }, ms); });
  deadline.catch(() => {});                                                                                // the race below consumes it; this keeps an unused rejection from being reported
  const failure = (e) => ({ ok: false, status: 0, data: null, kind: !!e && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "unavailable", retryable: true });
  try {
    // The deadline covers connecting AND reading the body, and it holds even for a fetch that ignores the abort signal.
    const r = await Promise.race([fetchFn(url, { ...init, signal: ctl.signal }), deadline]);
    let data = null, parsed = true;
    const text = await Promise.race([r.text(), deadline]);
    if (text) { try { data = JSON.parse(text); } catch { parsed = false; } }
    const kind = classifyStatus(r.status);
    if (kind === "ok" && json && (!parsed || data === null)) return { ok: false, status: r.status, data: null, kind: "malformed", retryable: false };
    const ra = Number(r.headers?.get?.("retry-after"));
    return { ok: kind === "ok", status: r.status, data: kind === "ok" || parsed ? data : null, kind, retryable: isRetryableKind(kind), ...(Number.isFinite(ra) && ra > 0 ? { retryAfterMs: Math.min(ra * 1000, 600_000) } : {}) };
  } catch (e) { return failure(e); }
  finally { clearTimeout(timer); }
}

/** For a result that came from a fake or an older shape without `kind`. */
export const kindOf = (r) => (r && r.kind) || classifyStatus(r ? r.status : 0);

/**
 * Text that is about to be written to a log: bearer tokens, purchase tokens inside URLs, token / signature / key query values and any long opaque string are replaced, then it is cut short.
 * Errors thrown by the platform's fetch can quote the URL they were calling, and a Google purchase token or an id_token is part of that URL.
 */
export function scrubLog(text) {
  return String(text ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/(tokens\/)[^\s/)?:'"]+/gi, "$1<redacted>")
    .replace(/\b(id_token|access_token|refresh_token|token|signature|assertion|key|secret)=[^&\s)'"]+/gi, "$1=<redacted>")
    .replace(/[A-Za-z0-9_+=-]{40,}/g, "<redacted>")
    .slice(0, 300);
}
