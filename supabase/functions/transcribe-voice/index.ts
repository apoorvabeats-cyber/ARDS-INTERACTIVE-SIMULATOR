// Edge Function: transcribe-voice
// Turns a short recording from the MDT room into text. It only returns text. It never runs an order: the app shows the text as a
// proposal and the doctor still has to press send and confirm every treatment.
//
// Request : POST multipart/form-data, field "audio" (a file, up to ~60 s), optional field "id" (a random id for this recording).
//           Authorization: Bearer <the signed-in user's access token>   apikey: <the public key>
// Response: { ok: true, text, model }   or   { ok: false, error: "<code>" }   (codes below; never a raw upstream message)
//
// Deploy (iPhone/dashboard): Supabase > Edge Functions > Deploy a new function > Via Editor > name it transcribe-voice > paste this file.
//   Then open its Settings and turn "Verify JWT with legacy secret" OFF and Save (this function checks the token itself, like admin-beta).
// Deploy (computer/CLI):    supabase functions deploy transcribe-voice --no-verify-jwt
// Secrets (Edge Functions > Secrets):
//   OPENAI_API_KEY      (NEW, required)  your OpenAI key. It lives only here, as a secret. It is never sent to a browser and never logged.
//   ALLOWED_ORIGINS     (already set for admin-beta) must include https://criticalcareuniverse.in (and any other site that uses the app)
//   ADMIN_EMAILS       (already set for admin-beta) who may use transcription while TRANSCRIBE_MODE is not "all"
//   TRANSCRIBE_MODE    (optional) "admins" (the default) = only the administrators in ADMIN_EMAILS may transcribe, everyone else is told it is
//                      not open yet and the app falls back to browser dictation. Set it to "all" ONLY after you have tried it yourself
//                      and seen it work against the real OpenAI API. Any other value is treated as "admins".
//   OPENAI_TRANSCRIBE_MODEL (optional) default gpt-4o-transcribe. "gpt-transcribe" (OpenAI's newer model) is also supported; the older
//                      models (gpt-4o-transcribe, gpt-4o-mini-transcribe, whisper-1) are scheduled by OpenAI to shut down on 26 Feb 2027.
// Injected by Supabase automatically (never set by hand): SUPABASE_URL and the public key (SUPABASE_PUBLISHABLE_KEYS or SUPABASE_ANON_KEY).
//
// Who may call it: a signed-in user whose beta_access row says "approved" (checked with the user's own token under row-level security).
// What it refuses: wrong method, no/odd token, not approved, audio over 8 MB, under 300 bytes, a type that is not audio, unknown form fields.
// Limits: OpenAI gets 25 s, then the call is abandoned ("timeout"). Per user, 30 recordings a minute (best effort: it is kept in memory
//   of the running instance, so it is a brake against a stuck button, not a hard quota; OpenAI and Supabase have their own limits).
// Duplicates: a second request with the same "id" from the same user within 2 minutes gets the first answer and OpenAI is not called twice
//   (also best effort, same reason).
// Audio is never stored and never logged. Logs carry only the event, the outcome and the time.

const env = (k: string): string => {
  try { return (globalThis as any).Deno?.env.get(k) ?? ""; } catch { return ""; }
};
function pickKey(namedJson: string, legacy: string): string {
  try {
    const all = JSON.parse(env(namedJson) || "{}");
    const v = all.default ?? Object.values(all)[0];
    if (typeof v === "string" && v) return v;
  } catch { /* fall back to the legacy variable */ }
  return env(legacy);
}

export const LIMITS = { maxBytes: 8 * 1024 * 1024, minBytes: 300, openaiMs: 25000, perMinute: 30, dupMs: 120000, maxText: 2000 };
const TYPES = new Set(["audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/x-m4a", "audio/m4a", "audio/aac", "audio/3gpp", "audio/flac", "video/webm", "video/mp4"]);
const EXT: Record<string, string> = { "audio/webm": "webm", "video/webm": "webm", "audio/mp4": "m4a", "video/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/aac": "m4a", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/3gpp": "mp4", "audio/flac": "flac" };
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ID_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;
// Spelling hints only: they help the model write drug names and units the way the order parser reads them. They are not orders.
const PROMPT = "ICU doctors giving orders in English with Hindi words. Drugs and units: noradrenaline, norepinephrine, adrenaline, vasopressin, dopamine, dobutamine, milrinone, levosimendan, nitroglycerin, isosorbide, phenylephrine, insulin, potassium chloride, meropenem, piperacillin tazobactam, furosemide, amiodarone, mcg/kg/min, mcg per minute, units per hour, mmol per hour, mEq, mg, grams, millilitres.";

// Strict list of administrator emails. null = unreadable, and then nothing is allowed in "admins" mode (fail closed).
const EMAIL = /^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/;
function parseAdmins(raw: string): string[] | null {
  if (!raw || !raw.trim()) return null;
  const out: string[] = [];
  for (const p of raw.split(",").map((x) => x.trim())) { if (!p || p.length > 254 || !EMAIL.test(p)) return null; out.push(p.toLowerCase()); }
  return out.length <= 50 ? out : null;
}
const PROMPT_NEW = "An ICU doctor giving treatment orders aloud, in English with some Hindi words.";
const KEYWORDS = ["noradrenaline", "norepinephrine", "adrenaline", "vasopressin", "dopamine", "dobutamine", "milrinone", "levosimendan", "nitroglycerin", "isosorbide", "phenylephrine", "insulin", "potassium chloride", "meropenem", "piperacillin tazobactam", "furosemide", "amiodarone", "mcg/kg/min", "mmol per hour", "units per hour"];
export type Deps = { fetch: typeof fetch; now: () => number; env: (k: string) => string };
const real: Deps = { fetch: (...a) => fetch(...a), now: () => Date.now(), env };

const recent = new Map<string, number[]>();                       // per user: recent request times
const seen = new Map<string, { at: number; p: Promise<Response> | null; body?: unknown }>();   // per user+id: the first answer

function origins(d: Deps): string[] { return d.env("ALLOWED_ORIGINS").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean); }
function cors(req: Request, d: Deps): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  const h: Record<string, string> = { "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
  if (o && origins(d).includes(o)) h["Access-Control-Allow-Origin"] = o;          // fail closed: unknown origins get no CORS header
  return h;
}
function json(req: Request, d: Deps, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req, d), "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function audit(event: string, extra: Record<string, unknown> = {}) { console.log(JSON.stringify({ audit: event, at: new Date().toISOString(), ...extra })); }

export async function handle(req: Request, d: Deps = real): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req, d) });
  if (req.method !== "POST") return json(req, d, { ok: false, error: "method_not_allowed" }, 405);

  const apiKey = d.env("OPENAI_API_KEY"), url = d.env("SUPABASE_URL").replace(/\/$/, "");
  const pub = pickKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY") || d.env("SUPABASE_ANON_KEY");
  if (!apiKey || !url || !pub) { audit("misconfigured", { what: !apiKey ? "openai_key" : "supabase" }); return json(req, d, { ok: false, error: "server_misconfigured" }, 500); }

  // 1. Cheap checks before any network call.
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token || token.length > 4096 || !JWT_SHAPE.test(token)) return json(req, d, { ok: false, error: "unauthenticated" }, 401);
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > LIMITS.maxBytes + 65536) return json(req, d, { ok: false, error: "too_large" }, 413);

  // 2. Who is calling, and are they approved? Identity comes only from Supabase Auth; approval from their own beta_access row.
  let uid = "";
  try {
    const r = await d.fetch(url + "/auth/v1/user", { headers: { Authorization: "Bearer " + token, apikey: pub } });
    if (r.status === 401 || r.status === 403) return json(req, d, { ok: false, error: "unauthenticated" }, 401);
    if (!r.ok) return json(req, d, { ok: false, error: "auth_unavailable" }, 503);
    const u = await r.json(); uid = typeof u?.id === "string" ? u.id : "";
    if (!uid || (!u.email_confirmed_at && !u.confirmed_at)) return json(req, d, { ok: false, error: "forbidden" }, 403);
    if (d.env("TRANSCRIBE_MODE").trim().toLowerCase() !== "all") {                       // staged roll-out: administrators only, until it has been tried for real
      const admins = parseAdmins(d.env("ADMIN_EMAILS")), email = typeof u?.email === "string" ? u.email.toLowerCase() : "";
      if (!admins || !email || !admins.includes(email)) { audit("refused", { reason: "not_enabled" }); return json(req, d, { ok: false, error: "not_enabled" }, 403); }
    }
  } catch { return json(req, d, { ok: false, error: "auth_unavailable" }, 503); }
  try {
    const r = await d.fetch(url + "/rest/v1/beta_access?select=access_status&user_id=eq." + encodeURIComponent(uid) + "&limit=1", { headers: { Authorization: "Bearer " + token, apikey: pub } });
    if (!r.ok) return json(req, d, { ok: false, error: "auth_unavailable" }, 503);
    const rows = await r.json();
    if (!Array.isArray(rows) || rows[0]?.access_status !== "approved") { audit("refused", { reason: "not_approved" }); return json(req, d, { ok: false, error: "forbidden" }, 403); }
  } catch { return json(req, d, { ok: false, error: "auth_unavailable" }, 503); }

  // 3. A brake on a stuck button (best effort, in memory).
  const now = d.now(), times = (recent.get(uid) ?? []).filter((t) => now - t < 60000);
  if (times.length >= LIMITS.perMinute) return json(req, d, { ok: false, error: "rate_limited" }, 429);
  times.push(now); recent.set(uid, times);

  // 4. The recording: strict form, strict type and size.
  let form: FormData;
  try { form = await req.formData(); } catch { return json(req, d, { ok: false, error: "bad_request" }, 400); }
  for (const k of form.keys()) if (k !== "audio" && k !== "id") return json(req, d, { ok: false, error: "bad_request" }, 400);
  const file = form.get("audio");
  if (!file || typeof file === "string") return json(req, d, { ok: false, error: "bad_request" }, 400);
  const blob = file as File, type = (blob.type || "").split(";")[0].trim().toLowerCase();
  if (!TYPES.has(type)) return json(req, d, { ok: false, error: "unsupported_type" }, 415);
  if (blob.size > LIMITS.maxBytes) return json(req, d, { ok: false, error: "too_large" }, 413);
  if (blob.size < LIMITS.minBytes) return json(req, d, { ok: false, error: "too_short" }, 422);
  const rid = form.get("id"), id = typeof rid === "string" && ID_SHAPE.test(rid) ? uid + ":" + rid : "";

  // 5. The same recording sent twice gets the first answer.
  for (const [k, v] of seen) if (now - v.at > LIMITS.dupMs) seen.delete(k);
  if (id && seen.has(id)) { const first = seen.get(id)!; if (first.p) { const r = await first.p; return new Response(r.clone().body, { status: r.status, headers: r.headers }); } }
  const run = transcribe(req, d, apiKey, blob, type);
  if (id) seen.set(id, { at: now, p: run });
  const res = await run;
  if (id && res.status !== 200) seen.delete(id);                  // a failure may be retried with the same id
  return new Response(res.clone().body, { status: res.status, headers: res.headers });
}

async function transcribe(req: Request, d: Deps, apiKey: string, blob: Blob, type: string): Promise<Response> {
  const model = d.env("OPENAI_TRANSCRIBE_MODEL") || "gpt-4o-transcribe";
  const fd = new FormData();
  fd.append("file", new File([blob], "audio." + (EXT[type] ?? "webm"), { type }));
  fd.append("model", model);
  if (/^gpt-transcribe/.test(model)) {                                  // the newer model: languages[] (never both), keywords[], no temperature or response_format
    fd.append("languages[]", "en"); fd.append("prompt", PROMPT_NEW); for (const k of KEYWORDS) fd.append("keywords[]", k);
  } else { fd.append("language", "en"); fd.append("response_format", "json"); fd.append("temperature", "0"); fd.append("prompt", PROMPT); }
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), LIMITS.openaiMs), t0 = d.now();
  try {
    const r = await d.fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + apiKey }, body: fd, signal: ctl.signal });
    if (!r.ok) {
      audit("openai_error", { status: r.status });
      if (r.status === 401 || r.status === 403) return json(req, d, { ok: false, error: "server_misconfigured" }, 502);
      if (r.status === 429) return json(req, d, { ok: false, error: "busy" }, 503);
      if (r.status === 400 || r.status === 413 || r.status === 415) return json(req, d, { ok: false, error: "unreadable_audio" }, 422);
      return json(req, d, { ok: false, error: "upstream_unavailable" }, 502);
    }
    const j = await r.json();
    const text = typeof j?.text === "string" ? j.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, LIMITS.maxText) : "";
    audit("transcribed", { ms: d.now() - t0, chars: text.length });
    if (!text) return json(req, d, { ok: false, error: "no_speech" }, 422);
    return json(req, d, { ok: true, text, model }, 200);
  } catch (e) {
    const aborted = (e as { name?: string })?.name === "AbortError";
    audit(aborted ? "openai_timeout" : "openai_unreachable");
    return json(req, d, { ok: false, error: aborted ? "timeout" : "upstream_unavailable" }, aborted ? 504 : 502);
  } finally { clearTimeout(timer); }
}

const D = (globalThis as any).Deno;
if (D && typeof D.serve === "function") D.serve((req: Request) => handle(req));
