/* Recording a spoken order and turning it into text. This file never decides what an order is and never sends one:
   it returns text, and the text goes into the same box the doctor can read and edit. From there the Phase 2 safeguards
   (units, doses, negation, corrections, a second press to confirm every treatment) apply exactly as for typed or dictated text.
   Pure functions plus one small recorder, so it can be tested without a browser. */

export const REC = { maxMs: 60000, minMs: 500, maxBytes: 8 * 1024 * 1024, uploadMs: 30000 };

/* iPhone Safari records audio/mp4 (AAC); Android Chrome records audio/webm (Opus). The first type the browser says it can write wins. */
const PREFER = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus", "audio/aac"];
export function pickMime(MR) {
  if (!MR) return "";
  if (typeof MR.isTypeSupported !== "function") return "";
  for (const t of PREFER) { try { if (MR.isTypeSupported(t)) return t; } catch (e) { /* try the next */ } }
  return "";
}
export const extFor = (mime) => { const m = String(mime || "").split(";")[0].toLowerCase(); return m === "audio/mp4" || m === "audio/aac" || m === "video/mp4" ? "m4a" : m === "audio/ogg" ? "ogg" : m === "audio/mpeg" ? "mp3" : m === "audio/wav" ? "wav" : "webm"; };
export const canRecord = (w) => { try { return !!(w && w.MediaRecorder && w.navigator && w.navigator.mediaDevices && typeof w.navigator.mediaDevices.getUserMedia === "function" && pickMime(w.MediaRecorder)); } catch (e) { return false; } };

/* what the doctor is told for each thing that can go wrong; nothing here ever shows a server message */
export const MESSAGES = {
  denied: "The microphone is blocked. Allow it in the browser settings, then try again.",
  nomic: "No microphone was found.",
  micbusy: "The microphone is in use by another app.",
  short: "That was too short. Hold the mic a little longer.",
  long: "That recording was too long. Say it in shorter parts.",
  too_large: "That recording was too large. Say it in shorter parts.",
  offline: "No connection. The recording is kept: press Retry when you are back online.",
  timeout: "Transcription took too long. The recording is kept: press Retry.",
  busy: "The transcription service is busy. The recording is kept: press Retry in a moment.",
  upstream_unavailable: "The transcription service did not answer. The recording is kept: press Retry.",
  auth_unavailable: "Could not check your sign-in just now. The recording is kept: press Retry.",
  no_speech: "No speech was heard. Try again, closer to the microphone.",
  unreadable_audio: "That recording could not be read. Try again.",
  unsupported_type: "This browser's audio format is not accepted. Type the order instead.",
  unauthenticated: "Your sign-in has expired. Sign in again.",
  forbidden: "This account is not approved for voice transcription.",
  not_enabled: "Voice transcription is not open to your account yet. Browser dictation is used instead.",
  rate_limited: "Too many recordings in a minute. Wait a moment.",
  not_deployed: "Voice transcription is not switched on yet. Browser dictation is used instead.",
  server_misconfigured: "Voice transcription is not set up correctly. Browser dictation is used instead.",
  bad_request: "That recording was not accepted. Try again.",
  unknown: "Transcription failed. The recording is kept: press Retry, or type the order.",
};
/* which failures are worth a Retry of the same recording, and which should fall back to the browser's own dictation */
export const RETRYABLE = new Set(["offline", "timeout", "busy", "upstream_unavailable", "auth_unavailable", "unknown"]);
export const FALL_BACK = new Set(["not_deployed", "server_misconfigured", "not_enabled"]);
export const messageFor = (code) => MESSAGES[code] || MESSAGES.unknown;

export const newId = (crypto_) => { try { const a = new Uint8Array(12); (crypto_ || globalThis.crypto).getRandomValues(a); return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join(""); } catch (e) { return String(Date.now()) + Math.random().toString(16).slice(2, 10); } };

/* the words that come back: plain text only, bounded, no markup and no control characters */
export function cleanTranscript(t) { return String(t == null ? "" : t).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 2000); }

/* Upload one recording. Resolves { ok:true, text } or { ok:false, code }. Never throws, never calls anything twice for one id.
   One recording in flight at a time per transcriber: a second call with the same id while the first is running returns the first. */
export function createTranscriber({ endpoint, getToken, anonKey, fetchFn, timeoutMs = REC.uploadMs, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const flying = new Map();
  async function go(blob, mime, id) {
    if (!blob || !blob.size) return { ok: false, code: "short" };
    if (blob.size > REC.maxBytes) return { ok: false, code: "too_large" };
    let token = "";
    try { token = await getToken(); } catch (e) { token = ""; }
    if (!token) return { ok: false, code: "unauthenticated" };
    const fd = new FormData(); fd.append("audio", blob, "voice." + extFor(mime || blob.type)); fd.append("id", id);
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timedOut = false; const timer = setTimer(() => { timedOut = true; ctl && ctl.abort(); }, timeoutMs);
    try {
      const r = await Promise.race([
        fetchFn(endpoint, { method: "POST", headers: { Authorization: "Bearer " + token, apikey: anonKey || "" }, body: fd, signal: ctl ? ctl.signal : undefined }),
        new Promise((_, rej) => { if (!ctl) setTimer(() => rej(Object.assign(new Error("timeout"), { name: "AbortError" })), timeoutMs); }),
      ]);
      if (r.status === 404) return { ok: false, code: "not_deployed" };
      let j = null; try { j = await r.json(); } catch (e) { j = null; }
      if (r.ok && j && j.ok === true && typeof j.text === "string") { const text = cleanTranscript(j.text); return text ? { ok: true, text, model: String(j.model || "") } : { ok: false, code: "no_speech" }; }
      const code = j && typeof j.error === "string" && MESSAGES[j.error] ? j.error : r.status === 401 ? "unauthenticated" : r.status === 429 ? "rate_limited" : r.status === 504 ? "timeout" : r.status >= 500 ? "upstream_unavailable" : "unknown";
      return { ok: false, code };
    } catch (e) {
      if (timedOut || (e && e.name === "AbortError")) return { ok: false, code: "timeout" };
      return { ok: false, code: "offline" };
    } finally { clearTimer(timer); }
  }
  return {
    send(blob, mime, id) { if (flying.has(id)) return flying.get(id); const p = go(blob, mime, id).finally(() => flying.delete(id)); flying.set(id, p); return p; },
    busy: () => flying.size > 0,
  };
}

/* The recorder. start() must be called from a tap or press (iPhone needs that to open the microphone).
   stop() resolves { ok:true, blob, mime, ms } or { ok:false, code }. Tracks are always released so the microphone indicator goes off. */
export function createRecorder(w, { setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), onLimit } = {}) {
  let st = null;                                                  // the one recording in progress
  const release = (s) => { try { s && s.stream && s.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* already stopped */ } };
  async function start() {
    if (st) return { ok: false, code: "micbusy" };
    const mime = pickMime(w.MediaRecorder);
    if (!mime) return { ok: false, code: "unsupported_type" };
    const me = { stream: null, rec: null, chunks: [], mime, t0: 0, timer: 0, done: null };
    st = me;
    try { me.stream = await w.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (e) { st = null; const n = e && e.name; return { ok: false, code: n === "NotFoundError" || n === "OverconstrainedError" ? "nomic" : n === "NotReadableError" || n === "AbortError" ? "micbusy" : "denied" }; }
    try {
      me.rec = new w.MediaRecorder(me.stream, { mimeType: mime });
      me.rec.ondataavailable = (e) => { if (e && e.data && e.data.size) me.chunks.push(e.data); };
      me.done = new Promise((res) => { me.rec.onstop = () => res(); me.rec.onerror = () => res(); });
      me.rec.start(); me.t0 = now();
      me.timer = setTimer(() => { onLimit && onLimit(); }, REC.maxMs);
      return { ok: true, mime };
    } catch (e) { release(me); st = null; return { ok: false, code: "unsupported_type" }; }
  }
  async function stop() {
    const me = st; if (!me) return { ok: false, code: "short" };
    st = null; clearTimer(me.timer);
    const ms = now() - me.t0;
    try { if (me.rec && me.rec.state !== "inactive") me.rec.stop(); } catch (e) { /* stopping twice is harmless */ }
    try { await Promise.race([me.done, new Promise((r) => setTimer(r, 3000))]); } catch (e) { /* use what was captured */ }
    release(me);
    const type = (me.rec && me.rec.mimeType) || me.mime;
    const blob = new w.Blob(me.chunks, { type: String(type).split(";")[0] || "audio/webm" });
    if (ms < REC.minMs || blob.size < 300) return { ok: false, code: "short" };
    if (ms > REC.maxMs + 2000) return { ok: false, code: "long" };
    return { ok: true, blob, mime: type, ms };
  }
  /* throw the recording away without using it (page hidden, sign-out) */
  function cancel() { const me = st; st = null; if (!me) return; clearTimer(me.timer); try { me.rec && me.rec.state !== "inactive" && me.rec.stop(); } catch (e) {} release(me); }
  return { start, stop, cancel, active: () => !!st };
}

/* The signed-in session is kept by the sign-in gate in this browser's storage under "ccu-beta-auth" (the page that holds the room is on the same site).
   Only the access token is read, only while it has more than 10 seconds left, and it is sent only to our own Supabase project. */
export function readStoredToken(storage, nowMs = Date.now(), key = "ccu-beta-auth") {
  try {
    const raw = storage && storage.getItem(key); if (!raw) return "";
    const j = JSON.parse(raw), s = j && (j.currentSession || j), tok = s && s.access_token;
    if (typeof tok !== "string" || !tok) return "";
    const exp = Number(s.expires_at); if (exp && exp * 1000 - nowMs < 10000) return "";
    return tok;
  } catch (e) { return ""; }
}
/* where the transcription function lives: our own project, from the same public config the sign-in uses */
export function transcribeEndpoint(cfg) {
  try {
    const base = String(cfg && cfg.supabaseUrl || "").replace(/\/$/, ""); if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(base)) return "";
    const fn = String(cfg.transcribeFunction || "transcribe-voice"); if (!/^[a-z0-9-]{1,60}$/.test(fn)) return "";
    return base + "/functions/v1/" + fn;
  } catch (e) { return ""; }
}
