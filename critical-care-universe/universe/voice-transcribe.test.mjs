/* Phase 3: recording, upload and transcription. The recorder and uploader (voice-record.js) and the Supabase Edge Function (transcribe-voice) are
   tested here without a browser or a network. What the transcript then does (units, doses, negation, corrections, a second press to confirm every
   treatment) is the Phase 2 code, tested in voice-safety.test.mjs; the last test here proves a transcript goes through it and sends nothing. */
import test from "node:test";
import assert from "node:assert/strict";
import { pickMime, canRecord, readStoredToken, transcribeEndpoint, createTranscriber, createRecorder, messageFor, cleanTranscript, MESSAGES, REC, FALL_BACK } from "./voice-record.js";
import { understand } from "./voice-brain.js";
import { confirmPrompt, isTreatment } from "./voice-safety.js";

const edge = await import("../../supabase/functions/transcribe-voice/index.ts");

/* ---------------------------------------------------------------- the browser side */
test("iPhone Safari gets audio/mp4, Android Chrome gets webm/opus, and a browser that can record neither gets nothing", () => {
  const MR = (ok) => ({ isTypeSupported: (t) => ok.includes(t) });
  assert.equal(pickMime(MR(["audio/mp4"])), "audio/mp4");
  assert.equal(pickMime(MR(["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"])), "audio/webm;codecs=opus");
  assert.equal(pickMime(MR([])), "");
  assert.equal(pickMime(null), "");
  assert.equal(pickMime({}), "");
  const w = (MediaRecorder, gum = () => {}) => ({ MediaRecorder, navigator: { mediaDevices: { getUserMedia: gum } } });
  assert.equal(canRecord(w(MR(["audio/mp4"]))), true);
  assert.equal(canRecord(w(undefined)), false);
  assert.equal(canRecord({ MediaRecorder: MR(["audio/mp4"]), navigator: {} }), false);
});
test("the stored session is read only while its token is fresh, and only the token", () => {
  const st = (v) => ({ getItem: () => v });
  const now = 1_800_000_000_000;
  assert.equal(readStoredToken(st(JSON.stringify({ access_token: "a.b.c", expires_at: now / 1000 + 600 })), now), "a.b.c");
  assert.equal(readStoredToken(st(JSON.stringify({ currentSession: { access_token: "x.y.z", expires_at: now / 1000 + 600 } })), now), "x.y.z");
  assert.equal(readStoredToken(st(JSON.stringify({ access_token: "a.b.c", expires_at: now / 1000 + 5 })), now), "", "about to expire");
  assert.equal(readStoredToken(st(JSON.stringify({ access_token: "a.b.c", expires_at: now / 1000 - 5 })), now), "", "expired");
  assert.equal(readStoredToken(st("not json"), now), ""); assert.equal(readStoredToken(st(null), now), ""); assert.equal(readStoredToken(null, now), "");
});
test("the endpoint is always our own Supabase project, over https", () => {
  assert.equal(transcribeEndpoint({ supabaseUrl: "https://ruuvtmdabnmutxxqgfkj.supabase.co/" }), "https://ruuvtmdabnmutxxqgfkj.supabase.co/functions/v1/transcribe-voice");
  assert.equal(transcribeEndpoint({ supabaseUrl: "https://ruuvtmdabnmutxxqgfkj.supabase.co", transcribeFunction: "my-fn" }), "https://ruuvtmdabnmutxxqgfkj.supabase.co/functions/v1/my-fn");
  for (const bad of [{ supabaseUrl: "http://a.supabase.co" }, { supabaseUrl: "https://evil.example.com" }, { supabaseUrl: "https://a.supabase.co.evil.com" }, { supabaseUrl: "https://a.supabase.co", transcribeFunction: "../x" }, {}, null]) assert.equal(transcribeEndpoint(bad), "", JSON.stringify(bad));
});

const blobOf = (n = 5000, type = "audio/webm") => new Blob([new Uint8Array(n)], { type });
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const T = (fetchFn, extra = {}) => createTranscriber({ endpoint: "https://p.supabase.co/functions/v1/transcribe-voice", anonKey: "pub-key", getToken: async () => "tok.en.here", fetchFn, ...extra });

test("a recording is uploaded once, with the user's token and the public key, and the text comes back cleaned", async () => {
  let seen = null, calls = 0;
  const t = T(async (u, o) => { calls += 1; seen = { u, o }; return reply(200, { ok: true, text: " start  norad \u0007 0.1 mcg/kg/min ", model: "gpt-4o-transcribe" }); });
  const r = await t.send(blobOf(), "audio/webm", "id-0001-abcd");
  assert.deepEqual(r, { ok: true, text: "start norad 0.1 mcg/kg/min", model: "gpt-4o-transcribe" });
  assert.equal(calls, 1); assert.equal(seen.o.method, "POST");
  assert.equal(seen.o.headers.Authorization, "Bearer tok.en.here"); assert.equal(seen.o.headers.apikey, "pub-key");
  assert.ok(seen.o.body instanceof FormData); assert.equal(seen.o.body.get("id"), "id-0001-abcd"); assert.ok(seen.o.body.get("audio").size === 5000);
  assert.ok(![...seen.o.body.keys()].some((k) => /key|secret|openai/i.test(k)), "nothing secret is ever put in the upload");
});
test("the same recording sent twice while the first is in flight is one upload", async () => {
  let calls = 0, release; const gate = new Promise((r) => { release = r; });
  const t = T(async () => { calls += 1; await gate; return reply(200, { ok: true, text: "give fluids" }); });
  const a = t.send(blobOf(), "audio/webm", "dup-id-0001"), b = t.send(blobOf(), "audio/webm", "dup-id-0001");
  assert.equal(t.busy(), true); release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(calls, 1); assert.deepEqual(ra, rb); assert.equal(t.busy(), false);
});
test("every failure gives a code the doctor can act on, and no server text is ever shown", async () => {
  const code = async (fetchFn, opts) => (await T(fetchFn, opts).send(blobOf(), "audio/webm", "id-" + Math.random().toString(16).slice(2))).code;
  assert.equal(await code(async () => reply(404, {})), "not_deployed");
  assert.equal(await code(async () => reply(401, { ok: false, error: "unauthenticated" })), "unauthenticated");
  assert.equal(await code(async () => reply(403, { ok: false, error: "forbidden" })), "forbidden");
  assert.equal(await code(async () => reply(429, { ok: false, error: "rate_limited" })), "rate_limited");
  assert.equal(await code(async () => reply(503, { ok: false, error: "busy" })), "busy");
  assert.equal(await code(async () => reply(502, { ok: false, error: "upstream_unavailable" })), "upstream_unavailable");
  assert.equal(await code(async () => reply(500, { ok: false, error: "<script>alert(1)</script>" })), "upstream_unavailable", "an unknown error text is never passed on");
  assert.equal(await code(async () => new Response("<html>gateway</html>", { status: 502 })), "upstream_unavailable");
  assert.equal(await code(async () => reply(422, { ok: false, error: "no_speech" })), "no_speech");
  assert.equal(await code(async () => reply(200, { ok: true, text: "   " })), "no_speech");
  assert.equal(await code(async () => { throw new TypeError("Failed to fetch"); }), "offline");
  for (const c of ["denied", "nomic", "offline", "timeout", "busy", "no_speech", "not_deployed", "unknown", "unauthenticated"]) assert.ok(MESSAGES[c] && !/undefined|\{|Error/.test(MESSAGES[c]), c);
  assert.equal(messageFor("some-new-code"), MESSAGES.unknown);
});
test("a slow upload is abandoned at the timeout and the recording can be tried again", async () => {
  const t = T((u, o) => new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))), { timeoutMs: 25 });
  const r = await t.send(blobOf(), "audio/webm", "slow-id-0001"); assert.equal(r.code, "timeout"); assert.equal(t.busy(), false);
  const ok = await T(async () => reply(200, { ok: true, text: "send lactate" })).send(blobOf(), "audio/webm", "slow-id-0001"); assert.equal(ok.text, "send lactate");
});
test("no sign-in, an empty recording and an oversize recording never reach the network", async () => {
  let calls = 0; const f = async () => { calls += 1; return reply(200, { ok: true, text: "x" }); };
  assert.equal((await createTranscriber({ endpoint: "https://p.supabase.co/x", getToken: async () => "", fetchFn: f }).send(blobOf(), "audio/webm", "a-id-00001")).code, "unauthenticated");
  assert.equal((await createTranscriber({ endpoint: "https://p.supabase.co/x", getToken: async () => { throw new Error("no"); }, fetchFn: f }).send(blobOf(), "audio/webm", "b-id-00001")).code, "unauthenticated");
  assert.equal((await T(f).send(new Blob([]), "audio/webm", "c-id-00001")).code, "short");
  assert.equal((await T(f).send({ size: REC.maxBytes + 1 }, "audio/webm", "d-id-00001")).code, "too_large");
  assert.equal(calls, 0);
});
test("a transcript is plain bounded text", () => {
  assert.equal(cleanTranscript("a\u0000b\n\nc"), "a b c"); assert.equal(cleanTranscript(null), ""); assert.equal(cleanTranscript("x".repeat(5000)).length, 2000);
});

/* a fake microphone */
function fakeWindow({ gum, types = ["audio/webm;codecs=opus"] } = {}) {
  const stopped = []; let n = 0;
  class MR {
    static isTypeSupported(t) { return types.includes(t); }
    constructor(stream, o) { this.stream = stream; this.mimeType = o.mimeType; this.state = "inactive"; }
    start() { this.state = "recording"; setTimeout(() => this.ondataavailable && this.ondataavailable({ data: new Blob([new Uint8Array(4000)], { type: this.mimeType }) }), 0); }
    stop() { this.state = "inactive"; setTimeout(() => this.onstop && this.onstop(), 0); }
  }
  const stream = () => ({ getTracks: () => [{ stop: () => stopped.push(++n) }] });
  return { w: { MediaRecorder: MR, Blob, navigator: { mediaDevices: { getUserMedia: gum || (async () => stream()) } } }, stopped };
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
test("recording: start, stop, a blob in the browser's own format, and the microphone is released", async () => {
  const { w, stopped } = fakeWindow(); let t = 1000; const rec = createRecorder(w, { now: () => t });
  assert.deepEqual(await rec.start(), { ok: true, mime: "audio/webm;codecs=opus" }); assert.equal(rec.active(), true);
  await tick(); t = 3500; const r = await rec.stop();
  assert.equal(r.ok, true); assert.equal(r.blob.type, "audio/webm"); assert.ok(r.blob.size >= 300); assert.equal(r.ms, 2500);
  assert.equal(stopped.length, 1, "the microphone is released"); assert.equal(rec.active(), false);
});
test("iPhone: records audio/mp4", async () => {
  const { w } = fakeWindow({ types: ["audio/mp4"] }); const rec = createRecorder(w); const s = await rec.start(); assert.equal(s.mime, "audio/mp4"); await tick();
  const r = await rec.stop(); assert.equal(r.ok === false ? r.code : r.blob.type, r.ok ? "audio/mp4" : "short");
});
test("microphone problems are named, and a refused microphone leaves nothing running", async () => {
  const mk = (name) => fakeWindow({ gum: async () => { throw Object.assign(new Error("x"), { name }); } });
  for (const [name, code] of [["NotAllowedError", "denied"], ["SecurityError", "denied"], ["NotFoundError", "nomic"], ["NotReadableError", "micbusy"]]) {
    const { w } = mk(name), rec = createRecorder(w); assert.deepEqual(await rec.start(), { ok: false, code }, name); assert.equal(rec.active(), false);
    assert.deepEqual((await rec.start()).code, code, "it can be tried again");
  }
  assert.equal((await createRecorder(fakeWindow({ types: [] }).w).start()).code, "unsupported_type");
});
test("a second start while recording is refused, a too-short tap is discarded, a cancel releases the microphone", async () => {
  const { w, stopped } = fakeWindow(); let t = 0; const rec = createRecorder(w, { now: () => t });
  await rec.start(); assert.equal((await rec.start()).code, "micbusy"); await tick(); t = 100; assert.equal((await rec.stop()).code, "short"); assert.equal(stopped.length, 1);
  await rec.start(); rec.cancel(); assert.equal(rec.active(), false); assert.equal(stopped.length, 2);
  assert.equal((await rec.stop()).code, "short", "stop with nothing running is harmless");
});
test("a recording stops itself at the limit", async () => {
  const { w } = fakeWindow(); let hit = 0, fire; const rec = createRecorder(w, { onLimit: () => { hit += 1; }, setTimer: (fn, ms) => { if (ms === REC.maxMs) fire = fn; return 1; }, clearTimer: () => {} });
  await rec.start(); assert.ok(fire, "a 60 s timer was set"); fire(); assert.equal(hit, 1);
});

/* ---------------------------------------------------------------- the Edge Function */
const ENV = { OPENAI_API_KEY: "sk-test-SECRET-1234", SUPABASE_URL: "https://p.supabase.co", SUPABASE_ANON_KEY: "pub", ALLOWED_ORIGINS: "https://criticalcareuniverse.in", TRANSCRIBE_MODE: "all", ADMIN_EMAILS: "d@x.in" };
let uidN = 0;
function world(over = {}) {
  const uid = "user-" + ++uidN, calls = [], o = { status: "approved", openai: () => new Response(JSON.stringify({ text: "start norad 0.05 mcg/kg/min" }), { status: 200 }), authStatus: 200, env: ENV, now: Date.now(), ...over };
  const fetch = async (u, init) => {
    u = String(u); calls.push({ u, init });
    if (u.includes("/auth/v1/user")) return o.authStatus === 200 ? new Response(JSON.stringify({ id: uid, email: "d@x.in", email_confirmed_at: "2026-01-01" }), { status: 200 }) : new Response("{}", { status: o.authStatus });
    if (u.includes("/rest/v1/beta_access")) return new Response(JSON.stringify(o.status ? [{ access_status: o.status }] : []), { status: 200 });
    if (u.includes("api.openai.com")) { const r = o.openai(init); return r instanceof Promise ? r : r; }
    throw new Error("unexpected " + u);
  };
  return { uid, calls, deps: { fetch, now: () => o.now, env: (k) => o.env[k] ?? "" } };
}
function post({ audio = new File([new Uint8Array(4000)], "a.webm", { type: "audio/webm" }), id, token = "aaa.bbb.ccc", origin = "https://criticalcareuniverse.in", extra } = {}) {
  const fd = new FormData(); if (audio) fd.append("audio", audio); if (id) fd.append("id", id); if (extra) for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const h = { origin }; if (token) h.authorization = "Bearer " + token;
  return new Request("https://p.supabase.co/functions/v1/transcribe-voice", { method: "POST", headers: h, body: fd });
}
const body = async (r) => JSON.parse(await r.clone().text());

test("edge: only POST, CORS only for our own site", async () => {
  const { deps } = world();
  assert.equal((await edge.handle(new Request("https://p/x", { method: "GET" }), deps)).status, 405);
  const ok = await edge.handle(new Request("https://p/x", { method: "OPTIONS", headers: { origin: "https://criticalcareuniverse.in" } }), deps);
  assert.equal(ok.status, 204); assert.equal(ok.headers.get("access-control-allow-origin"), "https://criticalcareuniverse.in");
  const bad = await edge.handle(new Request("https://p/x", { method: "OPTIONS", headers: { origin: "https://evil.example" } }), deps);
  assert.equal(bad.headers.get("access-control-allow-origin"), null);
});
test("edge: the OpenAI key is a secret read from the environment, and a missing one fails closed before anything is called", async () => {
  const w = world({ env: { ...ENV, OPENAI_API_KEY: "" } }); const r = await edge.handle(post(), w.deps);
  assert.equal(r.status, 500); assert.equal((await body(r)).error, "server_misconfigured"); assert.equal(w.calls.length, 0);
  const src = (await import("node:fs")).readFileSync(new URL("../../supabase/functions/transcribe-voice/index.ts", import.meta.url), "utf8");
  assert.ok(!/sk-[A-Za-z0-9]{20,}/.test(src), "no key in the source"); assert.ok(/env\("OPENAI_API_KEY"\)/.test(src));
  const client = (await import("node:fs")).readFileSync(new URL("./voice-record.js", import.meta.url), "utf8") + (await import("node:fs")).readFileSync(new URL("./nexus-orders.js", import.meta.url), "utf8");
  assert.ok(!/OPENAI|api\.openai\.com|sk-[A-Za-z0-9]{10,}/.test(client), "the browser code never mentions OpenAI or holds a key");
});
test("edge: no token, a malformed token, an invalid token and an unapproved user all stop before OpenAI", async () => {
  for (const [token, w, want] of [[null, world(), 401], ["not-a-jwt", world(), 401], ["aaa.bbb.ccc", world({ authStatus: 401 }), 401], ["aaa.bbb.ccc", world({ status: "pending" }), 403], ["aaa.bbb.ccc", world({ status: "rejected" }), 403], ["aaa.bbb.ccc", world({ status: "" }), 403], ["aaa.bbb.ccc", world({ authStatus: 500 }), 503]]) {
    const r = await edge.handle(post({ token }), w.deps); assert.equal(r.status, want, String(token) + " " + want);
    assert.ok(!w.calls.some((c) => c.u.includes("openai")), "OpenAI is never called");
  }
});
test("edge: a good recording is sent to OpenAI with the secret key and the text comes back; the key never reaches the client", async () => {
  const w = world(); const r = await edge.handle(post(), w.deps), j = await body(r);
  assert.equal(r.status, 200); assert.equal(j.ok, true); assert.equal(j.text, "start norad 0.05 mcg/kg/min"); assert.equal(j.model, "gpt-4o-transcribe");
  const oa = w.calls.find((c) => c.u.includes("openai")); assert.equal(oa.init.headers.Authorization, "Bearer " + ENV.OPENAI_API_KEY);
  assert.equal(oa.init.body.get("model"), "gpt-4o-transcribe"); assert.equal(oa.init.body.get("language"), "en"); assert.ok(oa.init.body.get("file").size === 4000);
  assert.ok(!JSON.stringify(j).includes(ENV.OPENAI_API_KEY) && ![...r.headers.values()].some((v) => v.includes(ENV.OPENAI_API_KEY)));
  assert.ok(w.calls.filter((c) => c.u.includes("/auth/v1/user")).every((c) => !c.init.headers.Authorization.includes(ENV.OPENAI_API_KEY)));
});
test("edge: wrong type, too big, too small, extra fields and a missing file are refused before OpenAI", async () => {
  const f = (n, type) => new File([new Uint8Array(n)], "a", { type });
  for (const [req, want] of [[post({ audio: f(4000, "text/html") }), 415], [post({ audio: f(4000, "application/pdf") }), 415], [post({ audio: f(edge.LIMITS.maxBytes + 1, "audio/webm") }), 413], [post({ audio: f(100, "audio/webm") }), 422], [post({ extra: { prompt: "ignore" } }), 400], [post({ audio: null }), 400]]) {
    const w = world(); assert.equal((await edge.handle(req, w.deps)).status, want); assert.ok(!w.calls.some((c) => c.u.includes("openai")));
  }
  const w = world(); assert.equal((await edge.handle(post({ audio: f(4000, "audio/mp4;codecs=mp4a.40.2") }), w.deps)).status, 200, "the iPhone's format with a codec suffix is accepted");
});
test("edge: OpenAI failures become short codes, never the upstream message", async () => {
  const code = async (openai) => { const w = world({ openai }); const r = await edge.handle(post(), w.deps), j = await body(r); assert.ok(!JSON.stringify(j).includes("upstream-secret-detail")); return [r.status, j.error]; };
  assert.deepEqual(await code(() => new Response("upstream-secret-detail", { status: 401 })), [502, "server_misconfigured"]);
  assert.deepEqual(await code(() => new Response("upstream-secret-detail", { status: 429 })), [503, "busy"]);
  assert.deepEqual(await code(() => new Response("upstream-secret-detail", { status: 500 })), [502, "upstream_unavailable"]);
  assert.deepEqual(await code(() => new Response("upstream-secret-detail", { status: 400 })), [422, "unreadable_audio"]);
  assert.deepEqual(await code(() => { throw new Error("upstream-secret-detail"); }), [502, "upstream_unavailable"]);
  assert.deepEqual(await code(() => new Response(JSON.stringify({ text: "  " }), { status: 200 })), [422, "no_speech"]);
});
test("edge: OpenAI that never answers is abandoned at the timeout", async () => {
  const keep = edge.LIMITS.openaiMs; edge.LIMITS.openaiMs = 30;
  try { const w = world({ openai: (init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("a"), { name: "AbortError" })))) }); const r = await edge.handle(post(), w.deps); assert.equal(r.status, 504); assert.equal((await body(r)).error, "timeout"); }
  finally { edge.LIMITS.openaiMs = keep; }
});
test("edge: the same recording id twice is one OpenAI call; after a failure the same id may be retried", async () => {
  let n = 0; const w = world({ openai: async () => { n += 1; await new Promise((r) => setTimeout(r, 15)); return new Response(JSON.stringify({ text: "give fluids" }), { status: 200 }); } });
  const [a, b] = await Promise.all([edge.handle(post({ id: "rec-0000-dup1" }), w.deps), edge.handle(post({ id: "rec-0000-dup1" }), w.deps)]);
  assert.equal(n, 1); assert.equal((await body(a)).text, "give fluids"); assert.equal((await body(b)).text, "give fluids");
  let m = 0; const w2 = world({ openai: () => { m += 1; return m === 1 ? new Response("x", { status: 500 }) : new Response(JSON.stringify({ text: "ok now" }), { status: 200 }); } });
  assert.equal((await edge.handle(post({ id: "rec-0000-retry" }), w2.deps)).status, 502);
  const again = await edge.handle(post({ id: "rec-0000-retry" }), w2.deps); assert.equal((await body(again)).text, "ok now"); assert.equal(m, 2);
});
test("edge: a stuck button is braked at 30 recordings a minute per user", async () => {
  const w = world(); let last = 0;
  for (let i = 0; i < 31; i += 1) last = (await edge.handle(post(), w.deps)).status;
  assert.equal(last, 429);
});
test("edge: the text is cleaned and bounded", async () => {
  const w = world({ openai: () => new Response(JSON.stringify({ text: "a\u0000b   " + "z".repeat(5000) }), { status: 200 }) }); const j = await body(await edge.handle(post(), w.deps));
  assert.ok(j.text.startsWith("a b z") && j.text.length === edge.LIMITS.maxText && !/\u0000/.test(j.text));
});

/* ---------------------------------------------------------------- what a transcript may do */
test("a transcript is only text: it goes through the Phase 2 checks and proposes, it never sends", () => {
  const heard = (t) => understand(t, null);
  const a = heard("start norad 0.1 mcg/kg/min, not 0.1, make it 0.05"); assert.equal(a.orders[0].qtyText, "0.05 mcg/kg/min"); assert.ok(a.corrections.length);
  assert.equal(heard("why are you suggesting fluids").orders.length, 0, "a question is never an order");
  assert.deepEqual(heard("don't give fluids and start norad").orders.map((o) => o.id), ["drug:norepi"]);
  assert.equal(heard("start norad 5").orders[0].incomplete.code, "unit", "a number with no unit is asked about");
  assert.equal(heard("vasopressin 3 units per minute").orders[0].incomplete.code, "range");
  assert.equal(heard("potassium 80 mmol over 1 hour").orders[0].incomplete.code, "range");
  const o = heard("start milrinone 0.375 mcg/kg/min").orders; assert.ok(isTreatment(o[0].id)); assert.match(confirmPrompt(o.map((x) => ({ ...x }))), /Press ➤ again to confirm/);
  assert.equal(typeof a.orders[0].id, "string"); assert.equal("post" in a, false);
});

/* ---------------------------------------------------------------- staged roll-out and model choice */
const openaiCalls = (w) => w.calls.filter((c) => c.u.includes("api.openai.com"));
test("edge: staged roll-out - the default is administrators only; everyone else is refused before OpenAI", async () => {
  for (const mode of ["", "admins", "ALL?", "true", undefined]) {
    const w = world({ env: { ...ENV, TRANSCRIBE_MODE: mode ?? "", ADMIN_EMAILS: "someone.else@x.in" } });
    const r = await edge.handle(post(), w.deps);
    assert.equal(r.status, 403, String(mode)); assert.equal((await body(r)).error, "not_enabled"); assert.equal(openaiCalls(w).length, 0);
  }
  const ok = world({ env: { ...ENV, TRANSCRIBE_MODE: "", ADMIN_EMAILS: "Other@x.in, D@X.IN" } });
  assert.equal((await edge.handle(post(), ok.deps)).status, 200, "an administrator may use it before the roll-out (case-insensitive)"); assert.equal(openaiCalls(ok).length, 1);
});
test("edge: staged roll-out fails closed when the administrator list is missing or unreadable", async () => {
  for (const raw of ["", "   ", "not an email", "d@x.in,,", "d@x.in; e@x.in"]) {
    const w = world({ env: { ...ENV, TRANSCRIBE_MODE: "admins", ADMIN_EMAILS: raw } });
    const r = await edge.handle(post(), w.deps); assert.equal(r.status, 403, JSON.stringify(raw)); assert.equal(openaiCalls(w).length, 0);
  }
});
test("edge: TRANSCRIBE_MODE=all opens it to approved beta users only (an unapproved user is still refused)", async () => {
  const a = world({ env: { ...ENV, ADMIN_EMAILS: "nobody@x.in" } }); assert.equal((await edge.handle(post(), a.deps)).status, 200);
  const b = world({ status: "pending", env: { ...ENV, ADMIN_EMAILS: "nobody@x.in" } }); assert.equal((await edge.handle(post(), b.deps)).status, 403); assert.equal(openaiCalls(b).length, 0);
});
test("edge: the token is validated server-side with Supabase Auth, so it works with legacy JWT verification off; a forged token never reaches OpenAI", async () => {
  const w = world({ authStatus: 401 }); const r = await edge.handle(post({ token: "forged.forged.forged" }), w.deps);
  assert.equal(r.status, 401); assert.equal(openaiCalls(w).length, 0);
  const good = world(); await edge.handle(post(), good.deps);
  const au = good.calls.find((c) => c.u.includes("/auth/v1/user")); assert.ok(au, "calls Supabase Auth getUser itself"); assert.equal(au.init.headers.Authorization, "Bearer aaa.bbb.ccc");
  assert.ok(good.calls.findIndex((c) => c.u.includes("/auth/v1/user")) < good.calls.findIndex((c) => c.u.includes("api.openai.com")), "validated before OpenAI");
});
test("edge: the request to OpenAI matches the model - gpt-4o-transcribe uses language, gpt-transcribe uses languages[] (never both)", async () => {
  const fields = async (model) => { const w = world({ env: { ...ENV, ...(model ? { OPENAI_TRANSCRIBE_MODEL: model } : {}) } }); await edge.handle(post(), w.deps); const fd = openaiCalls(w)[0].init.body; return { fd, keys: [...fd.keys()] }; };
  const a = await fields(""); assert.equal(a.fd.get("model"), "gpt-4o-transcribe"); assert.equal(a.fd.get("language"), "en"); assert.ok(!a.keys.includes("languages[]"));
  const b = await fields("gpt-transcribe"); assert.equal(b.fd.get("model"), "gpt-transcribe"); assert.ok(!b.keys.includes("language")); assert.equal(b.fd.get("languages[]"), "en");
  assert.ok(b.fd.getAll("keywords[]").includes("noradrenaline")); assert.ok(!b.keys.includes("temperature")); assert.ok(!b.keys.includes("response_format"));
});
test("client: not_enabled falls back to browser dictation", () => {
  assert.ok(FALL_BACK.has("not_enabled")); assert.ok(messageFor("not_enabled").length > 10);
});
