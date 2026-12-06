// Google Play and Apple App Store server calls. Server only. Purchase state always comes from the store's own API over TLS,
// never from the app and never from a notification's contents. Credentials come from Edge Function secrets and are never logged.
import { env, audit } from "./server.ts";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "./providererr.mjs";
import { loadCfg, notify, rpc, alertAdmins, events, storeMode } from "./payio.ts";
import * as appleLib from "npm:@apple/app-store-server-library@3.1.0";
import { X509Certificate } from "node:crypto";
import * as jsrsasign from "npm:jsrsasign@11.1.5";
import { makeAppleVerifier, chooseAppleLib, appleEnvironmentPolicy, APPLE_ROOT_CA_G3_DER_B64 } from "./applejws.mjs";
import { makePureAppleLib } from "./applepure.mjs";
import { makeAppleApi } from "./appleapi.mjs";

const b64u = (b: ArrayBuffer | Uint8Array | string) => { const u = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b); let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const pem = (p: string) => Uint8Array.from(atob(p.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));

// ---------------- Google Play ----------------
// Every call has a deadline (providererr.mjs). A timeout is never success and never "not found". Results: { ok, status, data, kind, retryable }.
const notConfigured = { ok: false, status: 503, data: null, kind: "not_configured", retryable: false };
let gTok: { t: string; exp: number } | null = null;
/** An access token for the Play Developer API: { token } or the failed result (kind not_configured | auth_failed | unavailable | timeout | rate_limited). */
export async function googleAccess(): Promise<{ token: string } | { fail: Record<string, unknown> }> {
  if (gTok && gTok.exp > Date.now() + 60000) return { token: gTok.t };
  let sa: any; try { sa = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON")); } catch { return { fail: notConfigured }; }
  if (!sa?.client_email || !sa?.private_key) return { fail: notConfigured };
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" })), claim = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3300 }));
  let sig: ArrayBuffer;
  try { const key = await crypto.subtle.importKey("pkcs8", pem(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]); sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim)); } catch { return { fail: notConfigured }; }
  const r = await providerFetch(fetch, "https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + claim + "." + b64u(sig) }) }, { timeoutMs: PROVIDER_TIMEOUT_MS.googleToken });
  if (!r.ok || !r.data?.access_token) return { fail: { ...r, ok: false, data: null, kind: r.ok ? "malformed" : (r.kind === "rejected" || r.kind === "not_found" ? "auth_failed" : r.kind) } };   // a refused token request (bad key, revoked account) is an authentication failure
  gTok = { t: r.data.access_token, exp: Date.now() + (r.data.expires_in ?? 3000) * 1000 }; return { token: gTok.t };
}
const gApi = (pkg: string) => `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}`;
async function googleCall(path: (pkg: string) => string, init: RequestInit = {}, json = true) {
  const pkg = env("GOOGLE_PACKAGE_NAME"); if (!pkg) return notConfigured;
  const a = await googleAccess(); if ("fail" in a) return a.fail as any;
  const r = await providerFetch(fetch, gApi(pkg) + path(pkg), { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: "Bearer " + a.token } }, { timeoutMs: PROVIDER_TIMEOUT_MS.google, json });
  if (r.kind === "auth_failed") gTok = null;                          // the cached token may have been revoked: the next call asks for a new one
  return r;
}
export function googleSubscription(token: string) { return googleCall(() => `/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`); }
/** orders.get: the order as Google has it (state, createTime, and total = the amount actually paid, with discounts and tax). */
export function googleOrder(orderId: string) { return googleCall(() => `/orders/${encodeURIComponent(orderId)}`); }
export async function googleAcknowledge(productId: string, token: string) {
  const r = await googleCall(() => `/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, false);
  return r.ok;                                                       // unacknowledged purchases are refunded by Google after about 3 days: always acknowledge after granting; a failure here is retried by the next verification
}

// ---------------- Apple ----------------
export async function appleJwt(): Promise<string | null> {
  const iss = env("APPLE_ISSUER_ID"), kid = env("APPLE_KEY_ID"), priv = env("APPLE_PRIVATE_KEY"), bid = env("APPLE_BUNDLE_ID");
  if (!iss || !kid || !priv || !bid) return null;
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: "ES256", kid, typ: "JWT" })), claim = b64u(JSON.stringify({ iss, iat: now, exp: now + 1500, aud: "appstoreconnect-v1", bid }));
  const key = await crypto.subtle.importKey("pkcs8", pem(priv), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claim));   // WebCrypto returns r||s, the JWT form
  return head + "." + claim + "." + b64u(sig);
}
/** GET against the App Store Server API, on the host of this deployment's environment, with a deadline. Result: { ok, status, data, env, kind, retryable } (kind: see providererr.mjs; not_configured = no credentials). */
export async function appleGet(path: string) {
  let jwt: string | null = null; try { jwt = await appleJwt(); } catch { jwt = null; }       // an unreadable private key is a configuration fault, not a crash
  if (!jwt) return { ...notConfigured, env: "" };
  // One host only: a production deployment never asks Apple's sandbox, a staging deployment never asks production. (Sandbox data is also refused by the verifier: this keeps the request itself honest.)
  const [host, name] = (await storeMode()) === "staging" ? ["api.storekit-sandbox.itunes.apple.com", "Sandbox"] : ["api.storekit.itunes.apple.com", "Production"];
  const r = await providerFetch(fetch, "https://" + host + path, { headers: { Authorization: "Bearer " + jwt } }, { timeoutMs: PROVIDER_TIMEOUT_MS.apple });
  return { ...r, env: name };
}
/** The verifier: Apple's official library, our bundle id and app id, Apple Root CA - G3 pinned. Built once; a missing setting makes every Apple call answer "not configured". */
let verifierP: Promise<any> | null = null;
export function appleVerifier() {
  if (!verifierP) verifierP = (async () => {
    // Supabase's hosted runtime (Deno 2.1.4-compatible) lacks X509Certificate members the official library needs: probe, and use the pure-JS equivalent there
    const der = Uint8Array.from(atob(APPLE_ROOT_CA_G3_DER_B64), (c) => c.charCodeAt(0));
    const { lib, backend } = chooseAppleLib({ official: appleLib, pure: makePureAppleLib(jsrsasign), X509Certificate, der });
    console.log("apple verification backend:", backend);
    // The environment policy comes from the database's store mode (production unless set otherwise), and the setting can only confirm it. A mismatch stops every Apple call ("not configured").
    const mode = await storeMode();
    let policy: string[];
    try { policy = appleEnvironmentPolicy(env("APPLE_ENVIRONMENTS"), mode); }
    catch (e) { console.warn(JSON.stringify({ ccu: "apple_environment_policy_refused", mode, reason: (e as Error).message })); throw e; }       // no setting value, token or id in the log
    console.log(JSON.stringify({ ccu: "apple_environment_policy", mode, environments: policy }));
    return makeAppleVerifier({
      lib, bundleId: env("APPLE_BUNDLE_ID"), appAppleId: env("APPLE_APP_ID") || undefined,
      environments: policy,
      onlineChecks: env("APPLE_ONLINE_CHECKS") !== "false",           // revocation (OCSP) on by default; only an explicit "false" turns it off
      jsr: jsrsasign,                                                  // the chain / certificate-status guard (applechain.mjs) runs for either backend
    });
  })().catch((e) => { verifierP = null; throw e; });
  return verifierP;
}
const appleApi = async () => makeAppleApi({ get: appleGet, verifier: await appleVerifier() });
export const appleSubscriptionByTransaction = async (id: string) => (await appleApi()).current(id);
export const appleTransaction = async (id: string) => (await appleApi()).transaction(id);
export const appleVerifyNotification = async (signedPayload: string) => (await appleApi()).verifyNotification(signedPayload);

/** Everything storeflow.mjs needs, wired to the real database and the real stores. */
export function storeDeps() {
  return {
    rpc, notify, alertAdmins, audit, events,
    diag: (code: string, o: Record<string, unknown>) => console.warn(JSON.stringify({ ccu: code, ...o })),          // non-sensitive: platform, environment, reason only
    cfg: async () => { const c = await loadCfg(); return { planId: c.planId, graceDays: c.graceDays }; },
    now: () => Date.now(),
    googleProduct: env("GOOGLE_PRODUCT_ID") || undefined, appleProduct: env("APPLE_PRODUCT_ID") || undefined,
    google: { subscription: googleSubscription, order: googleOrder, acknowledge: googleAcknowledge },
    apple: { current: appleSubscriptionByTransaction, transaction: appleTransaction, verifyNotification: appleVerifyNotification },
  };
}
