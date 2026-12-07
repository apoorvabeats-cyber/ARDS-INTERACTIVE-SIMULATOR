/* Critical Care Universe: access client (free trial, beta, subscription).
   Works on the gated page (auth/gate.js) and on every app page that loads auth/guard.js.
   THE SERVER DECIDES. This file never says how many seconds were used, never marks anything paid, and never trusts a payment "success" from
   the browser: it asks the Edge Functions (get-entitlement, start-trial, heartbeat-trial, pause-trial, create-payment-order, verify-payment ...)
   and shows what they answer. It holds no secrets: only the public Supabase URL and public key from auth/config.js, and the signed-in
   user's own session. */
(function () {
  "use strict";
  var A = window.ccuAccess = window.ccuAccess || {};
  var BEAT_MS = 15000;
  var OFFLINE_MS = (typeof window.CCU_OFFLINE_MS === "number" && window.CCU_OFFLINE_MS > 0) ? window.CCU_OFFLINE_MS : 50000;   /* no answer from the server for this long: the trial screen locks until it answers again */
  var S = { sb: null, cfg: null, token: "", ent: null, sid: "", beat: null, tick: null, endAt: 0, running: false, starting: false,
            warned5: false, warned1: false, wall: null, pill: null, toast: null, toastTimer: null, onGranted: null, bound: false, homeFn: null, locked: false };

  /* ---------- small helpers ---------- */
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function rand() { var a = new Uint8Array(16); (window.crypto || window.msCrypto).getRandomValues(a); var s = ""; for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
  function sid() {
    if (S.sid) return S.sid;
    try { var v = sessionStorage.getItem("ccu.sid"); if (v && /^[A-Za-z0-9_-]{8,80}$/.test(v)) return (S.sid = v); } catch (e) { /* private mode */ }
    S.sid = rand(); try { sessionStorage.setItem("ccu.sid", S.sid); } catch (e) {} return S.sid;
  }
  function mmss(n) { n = Math.max(0, Math.ceil(n)); var m = Math.floor(n / 60), s = n % 60; return (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s; }
  /* The wording the person ticks, and its version. These MUST match supabase/functions/_shared/policy.mjs: the server stores a fingerprint of this exact text and refuses any other version. */
  var CONSENT_TEXT = "I authorise automatic monthly charges of ₹580 until I turn auto-renewal off.", CONSENT_VERSION = "autorenew-2026-12-06", TERMS_VERSION = "2026-12-06";
  function rupees(paise) { var r = (paise || 0) / 100; return "₹" + (r % 1 ? r.toFixed(2) : String(r)); }
  function day(iso) { try { return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); } catch (e) { return ""; } }
  function native() { try { return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()); } catch (e) { return false; } }
  function platform() { try { return window.Capacitor.getPlatform(); } catch (e) { return "web"; } }
  function root() { return (S.cfg && S.cfg.appRoot) || ""; }

  /* ---------- server calls ---------- */
  async function fn(name, body, opts) {
    opts = opts || {};
    try {
      if (S.sb && !(opts.keepalive && S.token)) { var g = await S.sb.auth.getSession(); S.token = (g.data && g.data.session && g.data.session.access_token) || S.token; }
      if (!S.token) return { ok: false, status: 401, data: null };
      var r = await fetch(String(S.cfg.supabaseUrl).replace(/\/$/, "") + "/functions/v1/" + name, {
        method: "POST", cache: "no-store", keepalive: !!opts.keepalive,
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + S.token, "apikey": S.cfg.supabaseAnonKey },
        body: JSON.stringify(body || {})
      });
      var j = null; try { j = await r.json(); } catch (e) { j = null; }
      return { ok: r.ok, status: r.status, data: j };
    } catch (e) { return { ok: false, status: 0, data: null, network: true }; }
  }
  /* The synchronous variant used while the page is closing: it cannot wait for the session, so it uses the last token seen. */
  function fnSync(name, body) {
    try {
      if (!S.token || !S.cfg) return;
      fetch(String(S.cfg.supabaseUrl).replace(/\/$/, "") + "/functions/v1/" + name, { method: "POST", keepalive: true, cache: "no-store",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + S.token, "apikey": S.cfg.supabaseAnonKey }, body: JSON.stringify(body || {}) }).catch(function () {});
    } catch (e) {}
  }

  /** Ask the server what this account may do. {legacy} when the access functions are not deployed yet, {authExpired}, {error}, or the verdict. */
  async function entitle() {
    if (S.cfg && S.cfg.accessFunctions === false) return { legacy: true };      /* the access functions are not deployed on this project: no call is made (a call to a missing function fails the browser's preflight check) */
    var r = await fn("get-entitlement", {});
    if (r.status === 404) return { legacy: true };
    if (r.status === 401) return { authExpired: true };
    if (r.status === 403 && r.data && r.data.error === "email_not_verified") return { unverified: true };
    if (!r.ok || !r.data || !r.data.access) return { error: true, network: !!r.network };
    return r.data;
  }

  /* ---------- styles ---------- */
  var CSS = ".ca-pill{position:fixed;z-index:2147483200;left:50%;top:calc(env(safe-area-inset-top,0px) + 6px);transform:translateX(-50%);display:flex;align-items:center;gap:8px;padding:6px 13px;border-radius:99px;font:700 12px/1 Figtree,system-ui,-apple-system,sans-serif;letter-spacing:.12em;color:#dff6ff;background:rgba(6,20,43,.78);border:1px solid rgba(44,234,255,.45);box-shadow:0 6px 22px rgba(0,0,0,.45);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);cursor:pointer;user-select:none;-webkit-user-select:none}" +
    ".ca-pill b{font-variant-numeric:tabular-nums;letter-spacing:.06em;font-size:13px}.ca-pill i{width:7px;height:7px;border-radius:50%;background:#2ceaff;box-shadow:0 0 8px #2ceaff}" +
    ".ca-pill.idle i{background:#8fa6b8;box-shadow:none}.ca-pill.low{border-color:rgba(255,207,92,.7);color:#ffe9b0}.ca-pill.low i{background:#ffcf5c;box-shadow:0 0 8px #ffcf5c}" +
    ".ca-pill.crit{border-color:#ff6b6b;color:#ffd6d6;animation:ca-pulse 1s ease-in-out infinite}.ca-pill.crit i{background:#ff6b6b;box-shadow:0 0 10px #ff6b6b}@keyframes ca-pulse{50%{box-shadow:0 0 0 6px rgba(255,107,107,.18)}}" +
    ".ca-toast{position:fixed;z-index:2147483200;left:50%;top:calc(env(safe-area-inset-top,0px) + 44px);transform:translateX(-50%);max-width:min(92vw,420px);padding:10px 14px;border-radius:14px;font:600 13.5px/1.4 Figtree,system-ui,sans-serif;color:#eaf6ff;background:rgba(6,20,43,.92);border:1px solid rgba(44,234,255,.4);box-shadow:0 10px 30px rgba(0,0,0,.5);text-align:center}" +
    ".ca-toast.crit{border-color:#ff6b6b;background:rgba(48,10,16,.94);font-size:14.5px}.ca-toast button{margin-left:8px;min-height:30px;padding:0 12px;border-radius:99px;border:1px solid #2ceaff;background:rgba(44,234,255,.15);color:#fff;font:700 12px Figtree,sans-serif;cursor:pointer}" +
    ".ca-wall{position:fixed;inset:0;z-index:2147483600;overflow:auto;-webkit-overflow-scrolling:touch;background:radial-gradient(900px 520px at 80% -10%,rgba(24,138,255,.22),transparent 60%),#050a14;color:#eaf1f7;font:15px/1.5 Figtree,system-ui,-apple-system,sans-serif;padding:max(18px,env(safe-area-inset-top)) 16px max(24px,env(safe-area-inset-bottom))}" +
    ".ca-card{max-width:440px;margin:3vh auto 0;padding:20px 18px;border-radius:20px;background:linear-gradient(160deg,rgba(18,34,52,.88),rgba(7,14,22,.92));border:1px solid rgba(127,212,230,.3);box-shadow:0 24px 70px rgba(0,0,0,.55)}" +
    ".ca-card h1{font-size:21px;line-height:1.2;margin:0 0 6px}.ca-card h2{font-size:14px;letter-spacing:.12em;text-transform:uppercase;color:#8fc9d8;margin:16px 0 8px}.ca-sub{color:#a9b8c6;margin:0 0 14px;font-size:14px}" +
    ".ca-plan{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:14px;border-radius:14px;background:rgba(44,234,255,.08);border:1px solid rgba(44,234,255,.4);margin:0 0 12px}.ca-plan b{font-size:16px}.ca-plan span{font-size:22px;font-weight:800}.ca-plan small{display:block;color:#a9b8c6;font-weight:500;font-size:12.5px}" +
    ".ca-opt{display:flex;gap:11px;align-items:flex-start;padding:12px;border-radius:12px;border:1px solid rgba(190,220,250,.25);background:rgba(4,9,15,.5);margin:0 0 9px;cursor:pointer}.ca-opt input{margin-top:3px;width:20px;height:20px;flex:none;accent-color:#2ceaff}.ca-opt.on{border-color:#2ceaff;background:rgba(44,234,255,.08)}.ca-opt b{display:block}.ca-opt small{display:block;color:#a9b8c6;font-size:12.5px;line-height:1.45;margin-top:2px}" +
    ".ca-btn{display:block;width:100%;min-height:48px;margin:10px 0 0;padding:0 14px;border-radius:12px;border:1px solid rgba(150,230,255,.8);background:linear-gradient(135deg,#1aa8ff,#1261d6 60%,#0b3f9c);color:#fff;font:800 15px Figtree,system-ui,sans-serif;cursor:pointer;touch-action:manipulation}.ca-btn:disabled{opacity:.55;cursor:progress}" +
    ".ca-btn.ghost{background:rgba(255,255,255,.06);border-color:rgba(190,220,250,.35);font-weight:700}.ca-btn.warn{background:rgba(255,92,92,.14);border-color:rgba(255,120,120,.6);color:#ffb4b4}.ca-btn.sm{min-height:38px;font-size:13px;width:auto;display:inline-block;margin:0 6px 0 0;padding:0 12px}" +
    ".ca-msg{margin:10px 0 0;padding:10px 12px;border-radius:10px;font-size:13.5px;background:rgba(44,234,255,.08);border:1px solid rgba(44,234,255,.38);color:#bfeaf3}.ca-msg.err{background:rgba(255,92,92,.1);border-color:rgba(255,120,120,.5);color:#ffb4b4}.ca-msg.ok{background:rgba(60,220,150,.12);border-color:rgba(90,230,170,.55);color:#a8f0cd}" +
    ".ca-ck{display:flex;gap:10px;align-items:flex-start;font-size:13px;color:#cfdbe6;margin:12px 0 0}.ca-ck input{margin-top:2px;width:19px;height:19px;flex:none;accent-color:#2ceaff}.ca-ck a,.ca-foot a{color:#7fd4e6}.ca-foot{margin:16px 0 0;text-align:center;font-size:12.5px;color:#8a94a0}" +
    ".ca-row{display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid rgba(190,220,250,.12);font-size:13.5px}.ca-row span:last-child{text-align:right;color:#cfdbe6}.ca-x{position:absolute;right:12px;top:10px;background:none;border:0;color:#cfdbe6;font-size:26px;line-height:1;min-width:44px;min-height:44px;cursor:pointer}" +
    ".ca-spin{display:inline-block;width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;animation:ca-sp .7s linear infinite;vertical-align:-3px;margin-right:8px}@keyframes ca-sp{to{transform:rotate(360deg)}}";
  function style() { if (document.getElementById("ca-style")) return; var s = document.createElement("style"); s.id = "ca-style"; s.textContent = CSS; (document.head || document.documentElement).appendChild(s); }

  /* ---------- the free-trial pill and reminders ---------- */
  function ensurePill() {
    if (S.pill && S.pill.isConnected) return S.pill;
    style();
    var p = document.createElement("div"); p.className = "ca-pill idle"; p.setAttribute("role", "timer"); p.setAttribute("aria-label", "Free trial time left");
    p.innerHTML = '<i></i><span>FREE TRIAL</span><b>15:00</b>';
    p.addEventListener("click", function () { if (S.ent && S.ent.access === "trial") A.showPaywall(S.ent, { dismissible: true }); });
    document.documentElement.appendChild(p); S.pill = p; return p;
  }
  function removePill() { if (S.pill) { S.pill.remove(); S.pill = null; } }
  function say(text, crit, action) {
    style(); if (S.toast) S.toast.remove(); clearTimeout(S.toastTimer);
    var t = document.createElement("div"); t.className = "ca-toast" + (crit ? " crit" : ""); t.setAttribute("role", "status");
    t.innerHTML = esc(text) + (action ? ' <button type="button">' + esc(action) + "</button>" : "");
    if (action) t.querySelector("button").addEventListener("click", function () { t.remove(); A.showPaywall(S.ent, { dismissible: true }); });
    document.documentElement.appendChild(t); S.toast = t; S.toastTimer = setTimeout(function () { if (t.isConnected) t.remove(); }, crit ? 12000 : 6500);
  }
  function remaining() { return S.running ? Math.max(0, (S.endAt - Date.now()) / 1000) : (S.ent && S.ent.trial ? S.ent.trial.remainingSeconds : 0); }
  function paint() {
    if (!S.pill) return;
    var r = remaining(), b = S.pill.querySelector("b"); b.textContent = mmss(r);
    S.pill.className = "ca-pill" + (S.running ? "" : " idle") + (r <= 60 ? " crit" : r <= 300 ? " low" : "");
    if (S.running && r <= 300 && r > 60 && !S.warned5) { S.warned5 = true; say("5 minutes of your free trial left.", false); }
    if (S.running && r <= 60 && r > 0 && !S.warned1) { S.warned1 = true; say("1 minute left in your free trial. Subscribe to keep your access.", true, "Subscribe"); }
    if (S.running && S.lastOk && Date.now() - S.lastOk > OFFLINE_MS) { offlineLock(); return; }
    if (S.running && r <= 0) { S.running = false; stopTimers(); confirmEnd(); }
  }
  /* The server has not answered for OFFLINE_MS. The server credits a silent stretch at most MAX_CREDIT seconds, so time spent with the page cut off from it
     would be nearly free. The screen therefore locks and the local clock stops until the server answers again. (A front-end check: someone who edits this
     page can remove it; the server never credits more than its cap either way.) */
  function offlineLock() {
    if (S.offline) return; S.offline = true; S.running = false; stopTimers(); paint();
    style(); var w = wall(); w.innerHTML = '<div class="ca-card"><h1>Connection lost</h1><p class="ca-sub"><span class="ca-spin"></span>Your free trial is paused until we can reach the server again. Check your internet connection.</p></div>';
    clearInterval(S.retry); S.retry = setInterval(backOnline, 4000);
  }
  async function backOnline() {
    var r = await fn("heartbeat-trial", { session_id: sid() }); if (!r.data) return;
    clearInterval(S.retry); S.retry = null; S.offline = false; closeWall();
    if (r.data.error === "session_superseded") { supersededNotice(); return; }
    if (r.data.error === "not_running") { startTrial(); return; }
    adopt(r.data);
  }
  function stopTimers() { clearInterval(S.beat); clearInterval(S.tick); S.beat = S.tick = null; }
  function startTimers() {
    stopTimers();
    S.tick = setInterval(paint, 1000);
    S.beat = setInterval(function () { if (!document.hidden) heartbeat(); }, BEAT_MS);
  }

  /* ---------- trial control (all numbers come from the server's answers) ---------- */
  function adopt(d) {
    if (!d || !d.access) return;
    S.ent = Object.assign({}, S.ent || {}, d);
    if (d.access === "none" || d.subscriptionRequired) { S.running = false; stopTimers(); removePill(); A.showPaywall(S.ent, {}); return; }
    if (d.access !== "trial") { S.running = false; stopTimers(); removePill(); return; }
    var t = d.trial || {}; S.lastOk = Date.now();
    ensurePill();
    S.running = !!t.running;
    S.endAt = Date.now() + (t.remainingSeconds || 0) * 1000;
    if (S.running) startTimers(); else stopTimers();
    paint();
  }
  function trialOpen() { return S.ent && S.ent.access === "trial" && !S.locked; }
  async function startTrial() {
    if (!trialOpen() || S.starting || document.hidden) return;
    S.starting = true;
    try {
      if (!S.running) { var t = S.ent.trial || {}; S.running = true; S.lastOk = Date.now(); S.endAt = Date.now() + (t.remainingSeconds || 0) * 1000; ensurePill(); startTimers(); paint(); }   /* optimistic: the next answer corrects it */
      var r = await fn("start-trial", { session_id: sid() }, { keepalive: true });
      if (r.data && r.data.access) adopt(r.data);
      else if (r.status === 409 && r.data && r.data.error === "expired") { var e = await entitle(); if (e && e.access) adopt(e); }
      else if (!r.ok && !r.network) { S.running = false; stopTimers(); paint(); }
    } finally { S.starting = false; }
  }
  async function heartbeat() {
    if (!trialOpen() || !S.running) return;
    var r = await fn("heartbeat-trial", { session_id: sid() });
    if (!r.data) return;                                     /* offline blip: keep counting locally, the server credits at most 45 s per gap */
    if (r.data.error === "session_superseded") { supersededNotice(); return; }
    if (r.data.error === "not_running") { startTrial(); return; }
    adopt(r.data);
  }
  function lockExpired() { A.showPaywall(Object.assign({}, S.ent || {}, { access: "none", reason: "trial_expired", subscriptionRequired: true }), {}); }
  /* The local clock reached zero: ask the server. If it cannot be reached the screen stays locked rather than trusting a clock the user could slow down. */
  async function confirmEnd() {
    var r = await fn("heartbeat-trial", { session_id: sid() }), d = r.data;
    if (d && d.access && !(d.access === "trial" && d.trial && d.trial.remainingSeconds <= 2)) { adopt(d); return; }
    lockExpired();
  }
  function pause(sync) {
    if (!S.ent || S.ent.access !== "trial") return Promise.resolve();            /* paid and beta accounts never touch the trial */
    var was = S.running; S.running = false; stopTimers();
    if (!was && !(S.ent.trial && S.ent.trial.started)) return Promise.resolve();
    if (sync) { fnSync("pause-trial", { session_id: sid() }); return Promise.resolve(); }
    return Promise.race([fn("pause-trial", { session_id: sid() }, { keepalive: true }), new Promise(function (res) { setTimeout(res, 1500); })]).then(function (r) { if (r && r.data && r.data.access === "trial") { S.ent = Object.assign({}, S.ent, r.data); paint(); } });
  }
  function resume() { if (trialOpen() && S.ent.trial && S.ent.trial.started && !S.running) startTrial(); }
  function supersededNotice() {
    S.running = false; stopTimers();
    style(); var w = wall(); w.innerHTML = '<div class="ca-card"><h1>Your free trial is running elsewhere</h1><p class="ca-sub">Only one screen can use the free trial at a time. It is counting on another tab or device.</p><button class="ca-btn" type="button" id="caUse">Use it here instead</button><button class="ca-btn ghost" type="button" id="caOut">Sign out</button></div>';
    w.querySelector("#caUse").onclick = function () { closeWall(); startTrial(); };
    w.querySelector("#caOut").onclick = function () { A.signOut(); };
  }

  /* ---------- Home: the first tap on any button starts the trial ---------- */
  var INTERACTIVE = 'button,a[href],[role="button"],[role="tab"],[role="menuitem"],[role="switch"],input[type="button"],input[type="submit"],summary,[data-ccu-trigger]';
  function homeRoot() { return document.querySelector("[data-ccu-home]"); }
  function homeActive() {
    if (typeof S.homeFn === "function") { try { return !!S.homeFn(); } catch (e) { return false; } }
    var h = homeRoot(); return !!(h && h.isConnected && !h.hidden && h.getClientRects().length);
  }
  function onTap(ev) {
    if (!trialOpen() || S.running || S.starting) return;
    if (ev.isTrusted === false) return;                                            /* a click made by a script is not a person tapping: only real taps start the trial */
    var t = ev.target; if (!t || !t.closest) return;
    var b = t.closest(INTERACTIVE); if (!b || b.closest("[data-ccu-no-trial]") || b.disabled) return;
    var h = homeRoot();
    var inHome = !!(h && h.contains(b)) || !!b.closest("[data-ccu-home-chrome]");   /* the Home screen itself, and the app bar that sits around it */
    if (inHome && homeActive()) { try { sessionStorage.setItem("ccu-home-tap", String(Date.now())); } catch (e) {} startTrial(); }                                      /* only a real tap: this listener sees user clicks, never page load, login or scripts */
  }

  /* ---------- paywall / subscribe screen ---------- */
  function wall() {
    style(); closeWall(); var w = document.createElement("div"); w.className = "ca-wall"; w.setAttribute("role", "dialog"); w.setAttribute("aria-modal", "true");
    document.documentElement.appendChild(w); S.wall = w; return w;
  }
  function closeWall() { if (S.wall) { S.wall.remove(); S.wall = null; } }
  A.closeWall = closeWall;

  function wallTitle(ent) {
    var r = ent && ent.reason;
    if (r === "beta_ended") return ["Beta access has concluded", ""];
    if (r === "trial_expired") return ["Your free trial has ended", "Subscribe to keep using Critical Care Universe."];
    return ["Subscribe to continue", "Critical Care Universe needs an active subscription."];
  }
  var DEFAULT_NOTE = "Thank you for being part of the Critical Care Universe beta programme. Your feedback has helped us improve the platform. Beta access will conclude on [date]. Continued access after this date will require an active subscription.";
  async function closureNote() {
    try {
      var r = await S.sb.from("ccu_config").select("beta_shutdown_message,beta_shutdown_effective_at,beta_end_date").eq("id", 1).maybeSingle();
      var c = r.data || {}, at = c.beta_shutdown_effective_at || c.beta_end_date;
      return (c.beta_shutdown_message || DEFAULT_NOTE).replace("[date]", at ? day(at) : "the closing date");
    } catch (e) { return DEFAULT_NOTE.replace("[date]", "the closing date"); }
  }

  /* The one policy paragraph shown wherever a price or a subscription is shown. Keep it identical to legal/subscription.html. */
  var POLICY = "Your subscription provides premium access for one month from successful activation. Auto-renewal is optional and requires your explicit consent. If you disable auto-renewal, your existing access continues until the current subscription expires. You can manually purchase another month at any time. Subscription payments are non-refundable except where a refund or reversal is required by applicable law, payment-provider rules or app-store policies.";
  A.POLICY = POLICY;

  /** The subscribe screen. opts.dismissible: show a close button (used mid-trial and from the account page). */
  A.showPaywall = async function (ent, opts) {
    opts = opts || {}; ent = ent || S.ent || {};
    if (!opts.dismissible) { S.locked = true; S.running = false; stopTimers(); }      /* an optional subscribe screen does not stop the clock: the trial is still being used */
    var price = (ent.plan && ent.plan.pricePaise) || 58000, t = wallTitle(ent), w = wall(), nat = native();
    var mode = "one_time", busy = false;
    w.innerHTML = '<div class="ca-card" style="position:relative">' + (opts.dismissible ? '<button class="ca-x" type="button" aria-label="Close" id="caClose">×</button>' : "") +
      '<h1>' + esc(t[0]) + '</h1><p class="ca-sub" id="caLead">' + esc(t[1]) + '</p>' +
      '<div class="ca-plan"><div><b>CCU Monthly Subscription</b><small>Full access to all of Critical Care Universe</small></div><div style="text-align:right"><span>' + esc(rupees(price)) + '</span><small>per month</small></div></div>' +
      (ent.access === "paid" && ent.paid ? '<p class="ca-sub" id="caPaidThrough"><b>Paid through ' + esc(day(ent.paid.expiresAt)) + '.</b> Another month is added after that date.</p>' : (ent.paid && ent.paid.expiresAt ? '<p class="ca-sub" id="caPaidThrough"><b>Your last paid period ended ' + esc(day(ent.paid.expiresAt)) + '.</b></p>' : "")) +
      (nat ? '<div id="caStore"></div>' :
      '<label class="ca-opt on" id="caO1"><input type="radio" name="caMode" value="one_time" checked><div><b>Pay for one month</b><small>One payment for one month. Auto-renewal stays off and you will not be charged again unless you buy another month.</small></div></label>' +
      '<label class="ca-opt" id="caO2"><input type="radio" name="caMode" value="auto_renew"><div><b>Renew automatically every month</b><small>Your payment method is charged ' + esc(rupees(price)) + ' each month until you turn it off. Turning it off stops future charges and your access continues until the end of the month you paid for. Not every bank or UPI app supports automatic renewal: if yours does not, pay for one month instead.</small></div></label>' +
      '<label class="ca-ck"><input type="checkbox" id="caTerms"><span>I agree to the <a href="' + esc(root()) + 'legal/subscription.html" target="_blank" rel="noopener">subscription terms</a> and the <a href="' + esc(root()) + 'legal/privacy.html" target="_blank" rel="noopener">privacy policy</a>.</span></label>' +
      '<label class="ca-ck" id="caConsentRow" hidden><input type="checkbox" id="caConsent"><span>' + esc(CONSENT_TEXT) + '</span></label>' +
      '<button class="ca-btn" type="button" id="caPay">Subscribe</button>') +
      '<p class="ca-sub" id="caPolicy" style="font-size:12.5px;margin-top:12px">' + esc(POLICY) + '</p>' +
      '<div class="ca-msg" id="caMsg" hidden></div>' +
      '<button class="ca-btn ghost" type="button" id="caOut">Sign out</button>' +
      '<p class="ca-foot"><a href="' + esc(root()) + 'legal/support.html" target="_blank" rel="noopener">Support</a></p></div>';
    var msg = function (k, x) { var m = w.querySelector("#caMsg"); m.className = "ca-msg" + (k ? " " + k : ""); m.textContent = x; m.hidden = false; };
    if (ent.reason === "beta_ended") closureNote().then(function (n) { var l = w.querySelector("#caLead"); if (l) l.textContent = n; });
    w.querySelector("#caOut").onclick = function () { A.signOut(); };
    var cl = w.querySelector("#caClose"); if (cl) cl.onclick = function () { closeWall(); S.locked = false; if (S.ent && S.ent.access === "trial") resume(); };
    if (nat) { nativeStore(w, msg); return; }
    function syncMode() {
      mode = w.querySelector('input[name="caMode"]:checked').value;
      w.querySelector("#caO1").classList.toggle("on", mode === "one_time"); w.querySelector("#caO2").classList.toggle("on", mode === "auto_renew");
      w.querySelector("#caConsentRow").hidden = mode !== "auto_renew";
    }
    w.addEventListener("change", function (e) { if (e.target.name === "caMode") syncMode(); });
    w.querySelector("#caPay").onclick = async function () {
      if (busy) return;
      if (!w.querySelector("#caTerms").checked) return msg("err", "Please accept the subscription terms to continue.");
      if (mode === "auto_renew" && !w.querySelector("#caConsent").checked) return msg("err", "Tick the box to authorise automatic monthly charges, or choose to pay for one month.");
      busy = true; var b = w.querySelector("#caPay"); b.disabled = true; b.innerHTML = '<span class="ca-spin"></span>Opening secure payment';
      try { await pay(mode, msg); } catch (e) { msg("err", "We could not start the payment. Please try again."); }
      busy = false; b.disabled = false; b.textContent = "Subscribe";
    };
  };

  var PAY_ERR = { recent_payment: "A payment was just received. Your access will update in a moment; please wait a minute before buying again.", terms_required: "Please accept the subscription terms.", auto_renew_consent_required: "Please authorise automatic renewal, or pay for one month.", auto_renew_already_active: "Automatic renewal is already active on your account.", gateway_not_configured: "Online payment is not available yet. Please try again later.", auto_renew_not_configured: "Automatic renewal is not available yet. You can pay for one month instead.", gateway_error: "The payment service did not respond. Please try again.", plan_not_available: "This plan is not available right now.", checkout_in_progress: "Your payment window is already being prepared. Please wait a few seconds and try again.", terms_outdated: "The subscription terms were updated. Please reload the app and review them before subscribing." };
  function loadCheckout() {
    return new Promise(function (res, rej) {
      if (window.Razorpay) return res();
      var s = document.createElement("script"); s.src = "https://checkout.razorpay.com/v1/checkout.js"; s.onload = res; s.onerror = function () { rej(new Error("checkout")); };
      document.head.appendChild(s);
    });
  }
  async function pay(mode, msg) {
    var o = await fn("create-payment-order", { mode: mode, accept_terms: true, auto_renew_consent: mode === "auto_renew", terms_version: TERMS_VERSION, consent_version: mode === "auto_renew" ? CONSENT_VERSION : undefined });
    if (!o.ok || !o.data) return msg("err", (o.data && PAY_ERR[o.data.error]) || (o.network ? "We cannot reach the server. Check your connection." : "We could not start the payment. Please try again."));
    var d = o.data;
    try { await loadCheckout(); } catch (e) { return msg("err", "The secure payment window could not load. Check your connection and try again."); }
    var opts = { key: d.key_id, name: d.name, description: d.description, prefill: { email: d.prefill_email || "" }, theme: { color: "#1aa8ff" }, retry: { enabled: true, max_count: 2 },
      modal: { ondismiss: function () { msg("", "Payment window closed. You have not been charged unless you completed the payment."); } },
      handler: function (resp) { confirmPayment(mode, resp, msg); } };
    if (mode === "auto_renew") opts.subscription_id = d.subscription_id; else { opts.order_id = d.order_id; opts.amount = d.amount; opts.currency = d.currency; }
    var rz = new window.Razorpay(opts);
    rz.on("payment.failed", function (r) { msg("err", "The payment did not go through" + (r && r.error && r.error.description ? ": " + String(r.error.description).slice(0, 120) : "") + ". You can try again."); });
    rz.open();
  }
  /** The browser's "paid" is only a prompt. The server re-reads the payment; access changes only if it says so. */
  async function confirmPayment(mode, resp, msg) {
    msg("", "Confirming your payment. Please wait.");
    var body = { kind: mode === "auto_renew" ? "subscription" : "order", razorpay_payment_id: resp.razorpay_payment_id, razorpay_signature: resp.razorpay_signature };
    if (mode === "auto_renew") body.razorpay_subscription_id = resp.razorpay_subscription_id; else body.razorpay_order_id = resp.razorpay_order_id;
    var tries = 0, r;
    for (;;) {
      r = await fn("verify-payment", body);
      if (r.data && r.data.status === "pending" && tries < 12) { tries++; await new Promise(function (x) { setTimeout(x, 4000); }); continue; }
      break;
    }
    var e = await entitle();
    if (e && e.access === "paid") return granted(e);
    msg("err", r.data && r.data.status === "pending" ? "Your payment is still being confirmed by your bank. Access will switch on automatically once it is. You can close this screen and check again in a few minutes." : "We could not confirm that payment. If money was taken it will be returned or confirmed automatically; contact Support with your payment reference.");
  }
  function granted(ent) {
    closeWall(); S.locked = false; S.ent = ent; removePill(); S.running = false; stopTimers();
    say("Thank you. Your subscription is active.", false);
    if (typeof S.onGranted === "function") S.onGranted(ent);
  }

  /* Native apps use the store's own billing (Google Play Billing / StoreKit). The app wrapper provides window.CCU_NATIVE_BILLING; see supabase/README-access.md. */
  function nativeStore(w, msg) {
    var box = w.querySelector("#caStore"), nb = window.CCU_NATIVE_BILLING, plat = platform();
    if (!nb || typeof nb.purchase !== "function") { box.innerHTML = '<div class="ca-msg">Subscriptions in this app are handled by ' + (plat === "ios" ? "the App Store" : "Google Play") + '. In-app purchase is being set up and is not available in this build yet.</div>'; return; }
    box.innerHTML = '<button class="ca-btn" type="button" id="caBuy">Subscribe with ' + (plat === "ios" ? "Apple" : "Google Play") + '</button><button class="ca-btn ghost" type="button" id="caRestore">Restore purchases</button>' +
      '<p class="ca-sub" style="margin-top:10px;font-size:12.5px">' + esc(POLICY) + ' Manage auto-renewal in your ' + (plat === "ios" ? "Apple ID subscriptions" : "Google Play subscriptions") + ".</p>";
    async function go(kind) {
      msg("", "Contacting the store.");
      try {
        var g = await S.sb.auth.getSession(), uid = g.data && g.data.session && g.data.session.user && g.data.session.user.id;
        if (!uid) return msg("err", "Please sign in again.");
        /* The store purchase is bound to this account (Google: obfuscated account id; Apple: appAccountToken). The server rejects a purchase bound to anyone else. */
        var arg = { productId: "ccu_monthly", accountId: uid };
        var res = await (kind === "restore" && nb.restore ? nb.restore(arg) : nb.purchase(arg));
        if (!res || res.status === "cancelled") return msg("", "Cancelled. You have not been charged.");
        if (res.status === "pending") return msg("", "Your purchase is pending approval. Access starts when the store confirms the payment. You can reopen this screen later or use Restore purchases.");
        var token = String(res.purchaseToken || res.purchase_token || ""), txn = String(res.transactionId || res.transaction_id || "");
        if (plat === "ios" ? !txn : !token) return msg("err", "The store did not return a purchase to verify. Nothing was granted.");
        var r = plat === "ios" ? await fn("verify-apple-transaction", { transaction_id: txn }) : await fn("verify-google-purchase", { purchase_token: token });
        var e = await entitle(); if (e && e.access === "paid") return granted(e);                   /* access opens only when the SERVER says paid */
        msg("err", (r.data && r.data.error === "purchase_belongs_to_another_account") ? "That purchase belongs to a different account." : "We could not confirm that purchase yet. Please try Restore purchases in a minute.");
      } catch (e) { msg("err", "The store could not complete that. Please try again."); }
    }
    box.querySelector("#caBuy").onclick = function () { go("buy"); };
    box.querySelector("#caRestore").onclick = function () { go("restore"); };
  }

  /* ---------- account / subscription panel (settings, receipts, cancel auto-renew) ---------- */
  A.openAccount = async function () {
    var w = wall(); style();
    w.innerHTML = '<div class="ca-card" style="position:relative"><button class="ca-x" type="button" aria-label="Close" id="caClose">×</button><h1>Subscription</h1><p class="ca-sub"><span class="ca-spin"></span>Loading</p></div>';
    w.querySelector("#caClose").onclick = closeWall;
    var res = await Promise.all([fn("get-payment-status", {}), fn("get-payment-history", {})]), st = res[0].data, hi = res[1].data;
    var card = w.querySelector(".ca-card");
    if (!st) { card.innerHTML = '<button class="ca-x" type="button" aria-label="Close" id="caClose2">×</button><h1>Subscription</h1><div class="ca-msg err">We could not load your subscription. Check your connection and try again.</div>'; card.querySelector("#caClose2").onclick = closeWall; return; }
    var rows = "", sub = st.subscription;
    var line = function (a, b) { return '<div class="ca-row"><span>' + esc(a) + "</span><span>" + esc(b) + "</span></div>"; };
        rows += line("Access", st.access === "paid" ? "Subscribed" : st.access === "beta" ? "Beta programme" : st.access === "trial" ? "Free trial" : "Not subscribed");
    if (st.paid) rows += line("Paid through", day(st.paid.expiresAt)); else if (sub && sub.expiry) rows += line("Last paid through", day(sub.expiry));
    if (sub) { rows += line("Billing", sub.platform === "web" ? "Website payment" : sub.platform === "apple" ? "App Store" : "Google Play"); } rows += line("Auto-renewal", sub && sub.autoRenew ? "On" : "Off");
    var hist = (hi && hi.payments || []).map(function (p) {
      return '<div class="ca-row"><span>' + esc(day(p.created_at)) + " &middot; " + esc(rupees(p.amount_paise)) + '<br><small style="color:#8a94a0">' + esc(p.payment_status.replace("_", " ")) + (p.payment_method ? " &middot; " + esc(p.payment_method) : "") + "</small></span><span>" +
        (["captured", "partially_refunded", "refunded"].indexOf(p.payment_status) >= 0 ? '<button class="ca-btn sm ghost" type="button" data-rc="' + esc(p.id) + '">Receipt</button>' : "") + "</span></div>";
    }).join("");
    card.innerHTML = '<button class="ca-x" type="button" aria-label="Close" id="caClose2">×</button><h1>CCU Monthly Subscription — ' + esc(rupees((st.plan && st.plan.pricePaise) || 58000)) + '/month</h1>' + rows +
      (sub && sub.autoRenew && sub.platform === "web" ? '<button class="ca-btn warn" type="button" id="caCancel">Turn off automatic renewal</button>' : "") +
      (sub && sub.autoRenew && sub.platform !== "web" ? '<p class="ca-sub" style="margin-top:12px">Automatic renewal is managed in ' + (sub.platform === "apple" ? "your Apple ID subscriptions" : "Google Play subscriptions") + ".</p>" : "") +
      (!native() ? '<button class="ca-btn' + (st.access === "paid" ? " ghost" : "") + '" type="button" id="caSub">' + (st.access === "paid" ? "Buy another month" : "Subscribe") + '</button>' : "") +
      '<p class="ca-sub" id="caPolicy" style="margin-top:12px;font-size:12.5px">' + esc(POLICY) + '</p>' +
      '<h2>Payments</h2>' + (hist || '<p class="ca-sub">No payments yet.</p>') + '<div class="ca-msg" id="caMsg" hidden></div>';
    card.querySelector("#caClose2").onclick = closeWall;
    var m = function (k, x) { var e = card.querySelector("#caMsg"); e.className = "ca-msg " + k; e.textContent = x; e.hidden = false; };
    var cn = card.querySelector("#caCancel"); if (cn) cn.onclick = async function () {
      if (!window.confirm("Turn off automatic renewal? You will not be charged again. Access continues until " + (st.paid ? day(st.paid.expiresAt) : "the end of the paid period") + ".")) return;
      cn.disabled = true; var r = await fn("cancel-auto-renew", {});
      if (r.ok) { m("ok", "Automatic renewal is off. Access continues until " + day(r.data.accessUntil) + "."); cn.remove(); } else { cn.disabled = false; m("err", r.data && r.data.error === "cancel_in_store" ? "This subscription is managed in the store. Cancel it there." : "We could not cancel just now. Please try again."); }
    };
    var sb = card.querySelector("#caSub"); if (sb) sb.onclick = function () { A.showPaywall(S.ent || st, { dismissible: true }); };
    card.addEventListener("click", async function (e) { var b = e.target.closest("[data-rc]"); if (!b) return; b.disabled = true; var r = await fn("get-receipt", { id: b.getAttribute("data-rc") }); b.disabled = false; if (r.ok && r.data && r.data.receipt) receipt(r.data.receipt); else m("err", "Could not load that receipt."); });
  };
  function receipt(r) {
    var w = wall();
    w.innerHTML = '<div class="ca-card" id="caReceipt"><h1>Receipt ' + esc(r.number) + '</h1>' +
      [["Date", day(r.date)], ["Billed to", r.email], ["Description", r.description], r.period_start && r.period_end ? ["Month covered", day(r.period_start) + " to " + day(r.period_end)] : null, ["Amount", rupees(r.amount_paise) + " " + r.currency], ["Payment method", r.method || "Online payment"], ["Payment reference", r.payment_reference || ""], ["Status", String(r.status).replace("_", " ")], r.refunded_paise ? ["Refunded", rupees(r.refunded_paise)] : null, ["Issued by", r.seller.name + (r.seller.address ? ", " + r.seller.address : "") + (r.seller.gstin ? " (GSTIN " + r.seller.gstin + ")" : "")]]
        .filter(Boolean).map(function (x) { return '<div class="ca-row"><span>' + esc(x[0]) + "</span><span>" + esc(x[1]) + "</span></div>"; }).join("") +
      '<button class="ca-btn" type="button" id="caPrint">Print or save as PDF</button><button class="ca-btn ghost" type="button" id="caBack">Back</button></div>';
    w.querySelector("#caPrint").onclick = function () { window.print(); };
    w.querySelector("#caBack").onclick = function () { A.openAccount(); };
  }

  /* ---------- beta closure notice for doctors who still have beta access ---------- */
  async function betaNotice(ent) {
    try {
      if (!ent.beta || !ent.beta.closing) return;
      var key = "ccu.betaNote." + ent.beta.closing.at; if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, "1");
      var n = ent.beta.closing.message || DEFAULT_NOTE.replace("[date]", day(ent.beta.closing.at));
      say(n, false);
    } catch (e) {}
  }

  /* ---------- public API ---------- */
  A.init = function (o) {
    S.sb = o.sb; S.cfg = o.cfg; S.onGranted = o.onGranted || S.onGranted; if (o.homeActive) S.homeFn = o.homeActive; if (o.signOut) A.signOut = o.signOut;
    try { S.sb.auth.onAuthStateChange(function (ev, s) { if (ev === "SIGNED_OUT") S.token = ""; else if (s && s.access_token) S.token = s.access_token; }); } catch (e) {}
    if (!S.bound) {
      S.bound = true;
      document.addEventListener("click", onTap, true);                       /* capture phase: one listener for every Home button, present or future */
      document.addEventListener("visibilitychange", function () { if (document.hidden) pause(true); else resume(); });
      window.addEventListener("pagehide", function () { pause(true); });
      window.addEventListener("pageshow", function (e) { if (e.persisted) resume(); });
    }
  };
  A.entitle = entitle;
  /* The signed-in session, for the premium content gateway (auth/gateway.js). The token never leaves this site's own pages and worker. */
  A.credentials = async function () {
    try { if (!S.sb || !S.cfg) return null; var g = await S.sb.auth.getSession(), t = g.data && g.data.session && g.data.session.access_token; if (!t) return null;
      return { token: t, functionsUrl: String(S.cfg.supabaseUrl).replace(/\/$/, "") + "/functions/v1", anonKey: S.cfg.supabaseAnonKey }; } catch (e) { return null; }
  };
  A.call = function (name, body) { return fn(name, body || {}); };      /* signed-in call to an Edge Function, for auth/assets.js */
  /** Used by guard.js on a module page that was opened by a Home tap: wait (at most ~6 s) for the server to report the trial as started.
      The marker only decides whether to wait; the server's answer decides whether the page may open. */
  A.awaitHomeStart = async function () {
    var t = 0; try { t = +sessionStorage.getItem("ccu-home-tap") || 0; } catch (e) {}
    if (!t || Date.now() - t > 20000) return null;
    for (var i = 0; i < 9; i++) {
      var e = await entitle();
      if (e && e.access === "trial" && e.trial && e.trial.started) return e;
      if (e && e.access && e.access !== "trial" && e.access !== "none") return e;
      await new Promise(function (r) { setTimeout(r, 700); });
    }
    return null;
  };
  A.sessionId = sid;
  A.pause = function () { return pause(false); };
  A.homeActive = homeActive;
  A.setHomeActive = function (f) { S.homeFn = f; };
  A.state = function () { return { access: S.ent && S.ent.access, running: S.running, remaining: remaining(), locked: S.locked }; };
  /** Called with a verdict from entitle(). It NEVER starts a trial that has not started: only a tap on the Home screen does that (see onTap).
      It does resume a trial that was already started earlier (paused when the user left), because that time is in use again. */
  A.run = function (ent) {
    var wasLocked = S.locked; S.ent = ent; S.locked = false;
    if (ent.access === "none" || ent.subscriptionRequired) { A.showPaywall(ent, {}); return; }
    if (wasLocked) closeWall();                                                 /* the lock screen goes away once the server says access is back */
    if (ent.access === "trial") {
      ensurePill(); S.warned5 = ent.trial.remainingSeconds <= 300; S.warned1 = ent.trial.remainingSeconds <= 60;      /* a reminder already behind us is not repeated on every page */
      adopt(ent);
      if (ent.trial.started && !S.running) startTrial();                    /* already started earlier: keep counting. Otherwise wait for the first Home tap. */
    } else { removePill(); S.running = false; stopTimers(); if (ent.access === "beta") betaNotice(ent); }
  };
  A.signOut = A.signOut || function () { try { S.sb.auth.signOut({ scope: "local" }); } catch (e) {} location.replace(root() || "./"); };
})();
