// Google Play and Apple App Store server calls. Server only. Purchase state always comes from the store's own API over TLS,
// never from the app and never from a notification's contents. Credentials come from Edge Function secrets and are never logged.
import { env, db, audit } from "./server.ts";
import { applyToSub, claimCapture, loadCfg, notify } from "./payio.ts";

const b64u = (b: ArrayBuffer | Uint8Array | string) => { const u = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b); let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const pem = (p: string) => Uint8Array.from(atob(p.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
export function decodeJws(jws: string): any { try { const part = jws.split(".")[1]; return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))); } catch { return null; } }

// ---------------- Google Play ----------------
let gTok: { t: string; exp: number } | null = null;
export async function googleToken(): Promise<string | null> {
  if (gTok && gTok.exp > Date.now() + 60000) return gTok.t;
  let sa: any; try { sa = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON")); } catch { return null; }
  if (!sa?.client_email || !sa?.private_key) return null;
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" })), claim = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3300 }));
  const key = await crypto.subtle.importKey("pkcs8", pem(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + claim + "." + b64u(sig) }) });
  if (!r.ok) return null; const j = await r.json(); gTok = { t: j.access_token, exp: Date.now() + (j.expires_in ?? 3000) * 1000 }; return gTok.t;
}
export async function googleSubscription(token: string) {
  const at = await googleToken(), pkg = env("GOOGLE_PACKAGE_NAME"); if (!at || !pkg) return { ok: false, status: 503, data: null };
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`, { headers: { Authorization: "Bearer " + at } });
  return { ok: r.ok, status: r.status, data: r.ok ? await r.json() : null };
}
export async function googleAcknowledge(productId: string, token: string) {
  const at = await googleToken(), pkg = env("GOOGLE_PACKAGE_NAME"); if (!at || !pkg) return false;
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: "POST", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" }, body: "{}" });
  return r.ok;                                                       // unacknowledged purchases are refunded by Google after about 3 days: always acknowledge after granting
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
/** GET against the App Store Server API; tries production, then sandbox (TestFlight and App Review use sandbox). */
export async function appleGet(path: string) {
  const jwt = await appleJwt(); if (!jwt) return { ok: false, status: 503, data: null, env: "" };
  for (const [host, name] of [["api.storekit.itunes.apple.com", "Production"], ["api.storekit-sandbox.itunes.apple.com", "Sandbox"]]) {
    const r = await fetch("https://" + host + path, { headers: { Authorization: "Bearer " + jwt } });
    if (r.ok) return { ok: true, status: 200, data: await r.json(), env: name };
    if (r.status !== 404 && r.status !== 401) return { ok: false, status: r.status, data: null, env: name };
  }
  return { ok: false, status: 404, data: null, env: "" };
}
/** From any transaction id the user holds, read the CURRENT subscription state from Apple. */
export async function appleSubscriptionByTransaction(transactionId: string) {
  const t = await appleGet("/inApps/v1/transactions/" + encodeURIComponent(transactionId));
  if (!t.ok) return null;
  const first = decodeJws(t.data.signedTransactionInfo); if (!first?.originalTransactionId) return null;
  const s = await appleGet("/inApps/v1/subscriptions/" + encodeURIComponent(first.originalTransactionId));
  if (!s.ok) return null;
  for (const g of s.data.data ?? []) for (const l of g.lastTransactions ?? []) if (l.originalTransactionId === first.originalTransactionId) return { tx: decodeJws(l.signedTransactionInfo), renewal: l.signedRenewalInfo ? decodeJws(l.signedRenewalInfo) : null, originalId: first.originalTransactionId, environment: s.env };
  return null;
}

/** Common tail for both stores: bind to the account, record the transaction once, apply the mapped event, notify. */
export async function settleStore(o: { userId: string; platform: "google_play" | "apple"; ref: string; mapped: any; actor: string }) {
  const m = o.mapped;
  if (m.type === "ignore") return { ok: false, error: m.reason ?? "ignored" };
  const { data: other } = await db!.from("user_subscriptions").select("user_id").eq("platform", o.platform).eq("purchase_reference", o.ref).maybeSingle();
  if (other && other.user_id !== o.userId) return { ok: false, error: "purchase_belongs_to_another_account" };
  const cfg = await loadCfg();
  if (m.type === "payment_captured" && m.orderId) {
    const c = await claimCapture({ userId: o.userId, gateway: o.platform, paymentId: String(m.orderId), orderId: null, amountPaise: cfg.pricePaise, method: o.platform, planId: cfg.planId });
    if (c) await notify(o.userId, "success", { amountPaise: cfg.pricePaise, expiry: m.expiryMs ? new Date(m.expiryMs).toISOString() : null });
  }
  const { sub } = await applyToSub(o.userId, o.platform, o.ref, { type: m.type, expiryMs: m.expiryMs, autoRenew: m.autoRenew, paymentId: m.orderId });
  await audit(o.actor, "store_event:" + m.type, o.ref, { platform: o.platform });
  if (m.type === "refunded" || m.type === "revoked") await notify(o.userId, "reversal", { amountPaise: cfg.pricePaise });
  if (m.type === "expired") await notify(o.userId, "expiry");
  return { ok: true, sub };
}
