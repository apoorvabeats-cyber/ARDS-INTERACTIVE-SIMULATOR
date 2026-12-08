// Edge Function: admin-beta
// Lets an ADMIN list beta users and approve / reject them. The service-role key lives ONLY here, as a server-side env var.
// Deploy (iPhone/dashboard): Supabase > Edge Functions > Deploy a new function > Via Editor > name it admin-beta > paste this file. Then Settings > turn "Verify JWT with legacy secret" OFF and Save (this function checks the token itself).
// Deploy (computer/CLI):    supabase functions deploy admin-beta
// Secrets (Edge Functions > Secrets, or CLI): ADMIN_EMAILS="you@example.com,other@example.com"  ALLOWED_ORIGINS="https://<user>.github.io"
// Secret names cannot start with SUPABASE_ (reserved).
// Injected by Supabase automatically (never set them by hand, never print them): SUPABASE_URL, and the server key from
// SUPABASE_SECRET_KEYS (new projects) or SUPABASE_SERVICE_ROLE_KEY (legacy). Only ADMIN_EMAILS and ALLOWED_ORIGINS are yours to set.
// Pinned to an exact version so a new upstream release can never change this function by surprise.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
function pickServiceKey(): string {
  // New API keys: SUPABASE_SECRET_KEYS is a JSON object of named secret keys. Legacy projects: SUPABASE_SERVICE_ROLE_KEY.
  try {
    const all = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    const v = all.default ?? Object.values(all)[0];
    if (typeof v === "string" && v) return v;
  } catch { /* fall back to the legacy variable */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const SERVICE_KEY = pickServiceKey();
const ADMINS = (Deno.env.get("ADMIN_EMAILS") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ORIGINS = ["ALLOWED_ORIGINS", "ALLOWED_ORIGINS_2", "ALLOWED_ORIGINS_3", "ALLOWED_ORIGINS_4"].flatMap((k) => (Deno.env.get(k) ?? "").split(/[,;\s]+/)).map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
const STATUSES = ["pending", "approved", "rejected"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const admin = SUPABASE_URL && SERVICE_KEY ? createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }) : null;

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  const h: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (o && ORIGINS.includes(o)) h["Access-Control-Allow-Origin"] = o;   // fail closed: unknown origins get no CORS header
  return h;
}
// Logging policy: a log line carries the action, the administrator's and the target's internal user ids, a time, a result and an error CATEGORY. It never carries an e-mail address,
// a token or a database error message (which can quote the row). The database audit row (access_audit_log) is the durable accountability record; the log line is only a convenience.
function logEvent(o: Record<string, unknown>) { console.log(JSON.stringify({ audit: "admin_beta", at: new Date().toISOString(), ...o })); }
const category = (e: any) => { const c = e && typeof e === "object" ? String(e.code ?? "") : ""; return /^[0-9A-Z]{5}$/.test(c) ? "db:" + c : /^PGRST\d{3}$/.test(c) ? "api:" + c : "error"; };
async function auditRow(actor: string, action: string, target: string, detail: Record<string, unknown>) {
  try { const { error } = await admin!.from("access_audit_log").insert({ actor, action, target, detail }); if (error) logEvent({ action: "audit_write_failed", error: category(error) }); }
  catch (e) { logEvent({ action: "audit_write_failed", error: category(e) }); }                     // the audit table must never break the action it records
}
function json(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "method_not_allowed" }, 405);
  if (!admin) return json(req, { error: "server_misconfigured" }, 500);   // no server key available: fail closed, reveal nothing

  // 1. Who is calling? Validate the JWT with Supabase Auth (never trust a client-sent email).
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json(req, { error: "unauthenticated" }, 401);
  const { data: who, error: whoErr } = await admin.auth.getUser(token);
  if (whoErr || !who?.user) { logEvent({ action: "authz_denied", reason: "unauthenticated", result: "denied" }); return json(req, { error: "unauthenticated" }, 401); }
  const u = who.user;

  // 2. Are they an admin? Allow-list kept in a server-side secret. Email must be verified.
  const email = (u.email ?? "").toLowerCase();
  if (!u.email_confirmed_at || !email || !ADMINS.includes(email)) { logEvent({ action: "authz_denied", reason: "not_admin", caller_id: u.id, result: "denied" }); return json(req, { error: "forbidden" }, 403); }

  let body: any = {};
  try { body = await req.json(); } catch { /* empty */ }

  // 3. Actions
  if (body.action === "list") {
    const { data, error } = await admin.from("beta_access")
      .select("user_id,email,access_status,created_at").order("created_at", { ascending: false }).limit(1000);
    if (error) { logEvent({ action: "list", admin_id: u.id, result: "failed", error: category(error) }); return json(req, { error: "db_error" }, 500); }
    logEvent({ action: "list", admin_id: u.id, result: "ok", count: data?.length ?? 0 });
    return json(req, { users: data, me: email });
  }
  if (body.action === "set") {
    const status = String(body.status ?? "");
    const id = String(body.user_id ?? "");
    if (!STATUSES.includes(status) || !UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    if (id === u.id) return (logEvent({ action: "beta_set", admin_id: u.id, target_user_id: id, status, result: "denied", reason: "own_account" }), json(req, { error: "cannot_change_own_access" }, 403));   // self-approval protection: an administrator cannot change their own beta status
    const { data, error } = await admin.from("beta_access").update({ access_status: status }).eq("user_id", id)
      .select("user_id,email,access_status,created_at").maybeSingle();
    if (error) { logEvent({ action: "beta_set", admin_id: u.id, target_user_id: id, status, result: "failed", error: category(error) }); return json(req, { error: "db_error" }, 500); }
    if (!data) { logEvent({ action: "beta_set", admin_id: u.id, target_user_id: id, status, result: "failed", error: "not_found" }); return json(req, { error: "not_found" }, 404); }
    logEvent({ action: "beta_set", admin_id: u.id, target_user_id: id, status, result: "ok" });
    await auditRow(email, "set_beta", id, { access_status: status, admin_id: u.id, target_user_id: id });          // same shape as admin-access: actor = the administrator, target = the account's id
    return json(req, { user: data });
  }
  return json(req, { error: "unknown_action" }, 400);
});
