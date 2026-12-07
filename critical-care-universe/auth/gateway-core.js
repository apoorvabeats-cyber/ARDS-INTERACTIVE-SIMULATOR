/* Critical Care Universe: premium content gateway, decision logic.
   Premium files are NOT in the public website any more: they live in a private bucket. The service worker (ccu-gateway-sw.js) answers requests for those
   addresses by asking the server (get-asset-url) for a short-lived link, which the server issues only after it has checked the account's CURRENT entitlement.
   This file holds every decision, with all outside things (network, clock, the person's session) passed in, so the same code runs in the browser worker and in node tests.
   Nothing here can grant access: the server decides; this code only refuses faster and never falls back to a public copy once the move is finished ("strict"). */
(function (root, factory) { var api = factory(); if (typeof module === "object" && module.exports) module.exports = api; else root.CCUGateway = api; })(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var MIME = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", json: "application/json; charset=utf-8",
    glb: "model/gltf-binary", gltf: "model/gltf+json", bin: "application/octet-stream", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", svg: "image/svg+xml", gif: "image/gif", ico: "image/x-icon",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", pdf: "application/pdf", csv: "text/csv; charset=utf-8", txt: "text/plain; charset=utf-8", wasm: "application/wasm", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf" };
  var LINK_CACHE_MS = 30000, BATCH_MS = 15, BATCH_MAX = 20, CREDS_MS = 15000;

  function mimeFor(path) { var m = /\.([A-Za-z0-9]+)$/.exec(path); return (m && MIME[m[1].toLowerCase()]) || "application/octet-stream"; }

  /** The repository path a request means, or null if the address is ambiguous or tries to escape. Decoded once; anything still percent-encoded afterwards is refused. */
  function normalize(pathname, base) {
    var p = String(pathname || ""); base = base || "/";
    if (p.indexOf(base) !== 0) return null;
    p = p.slice(base.length);
    if (/%2f|%5c/i.test(p)) return null;                                            /* an encoded slash or backslash is never a path separator here: refuse rather than guess what the server would do */
    try { p = decodeURIComponent(p); } catch (e) { return null; }
    if (/%[0-9A-Fa-f]{2}/.test(p) || /[\u0000-\u001f\\]/.test(p) || p.indexOf("//") >= 0) return null;
    var segs = p.split("/");
    for (var i = 0; i < segs.length; i++) if (segs[i] === ".." || segs[i] === ".") return null;
    return p;
  }
  /** The premium file this address means (a set of repository paths), following the same address forms GitHub Pages did: "dir/" -> dir/index.html, "page" -> page.html. */
  function resolve(pathname, set, base) {
    var p = normalize(pathname, base); if (p === null) return null;
    var cands = [p];
    if (p === "" || /\/$/.test(p)) cands.push(p + "index.html");
    else if (!/\.[A-Za-z0-9]{1,6}$/.test(p.split("/").pop())) { cands.push(p + ".html"); cands.push(p + "/index.html"); }
    for (var i = 0; i < cands.length; i++) if (cands[i] && set.has(cands[i])) return cands[i];
    return null;
  }
  function isNavigation(req) { return req.mode === "navigate" || req.destination === "document" || req.destination === "iframe" || req.destination === "frame"; }

  var NO_STORE = { "Cache-Control": "no-store, max-age=0", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin", "Referrer-Policy": "no-referrer" };
  function deny(status, error, nav, loginUrl) {
    if (nav && loginUrl && status !== 405 && status !== 503) return new Response(null, { status: 302, headers: Object.assign({ Location: loginUrl }, NO_STORE) });
    return new Response(JSON.stringify({ error: error }), { status: status, headers: Object.assign({ "Content-Type": "application/json" }, NO_STORE) });
  }

  /** deps: { fetch, now(), getCredentials() -> {token, functionsUrl, anonKey}|null, loginUrl, mode: "transition"|"strict" } */
  function create(deps) {
    var cache = new Map(), pending = new Map(), queue = [], timer = null, creds = null, credsAt = 0;
    var stats = { linkRequests: 0, upstreamFetches: 0 };
    function now() { return deps.now ? deps.now() : Date.now(); }

    async function credentials(force) {
      if (!force && creds && now() - credsAt < CREDS_MS) return creds;
      var c = null; try { c = await deps.getCredentials(); } catch (e) { c = null; }
      creds = c && c.token && c.functionsUrl ? c : null; credsAt = now(); return creds;
    }
    function forget() { creds = null; credsAt = 0; cache.clear(); }

    async function flush() {
      timer = null; var batch = queue.splice(0, BATCH_MAX); if (queue.length) timer = setTimeout(flush, 0);
      var keys = batch.map(function (b) { return b.key; }), c = await credentials();
      var fail = function (r) { batch.forEach(function (b) { b.resolve(r); }); };
      if (!c) return fail({ ok: false, status: 401, error: "sign_in_required" });
      var res;
      try {
        stats.linkRequests++;
        res = await deps.fetch(String(c.functionsUrl).replace(/\/$/, "") + "/get-asset-url", { method: "POST", cache: "no-store", credentials: "omit",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + c.token, "apikey": c.anonKey || "" }, body: JSON.stringify({ paths: keys }) });
      } catch (e) { return fail({ ok: false, status: 503, error: "network" }); }
      var body = null; try { body = await res.json(); } catch (e) { body = null; }
      if (res.status === 401) forget();
      if (!res.ok) return fail({ ok: false, status: res.status, error: (body && body.error) || "unavailable" });
      var urls = (body && body.urls) || {}, ttl = Math.min(LINK_CACHE_MS, Math.max(5000, ((body && body.expiresInSeconds) || 60) * 500));
      batch.forEach(function (b) {
        var u = urls[b.key];
        if (u) { cache.set(b.key, { url: u, until: now() + ttl }); b.resolve({ ok: true, url: u }); }
        else b.resolve({ ok: false, status: 404, error: "not_found" });
      });
    }
    function link(key) {
      var hit = cache.get(key); if (hit && hit.until > now()) return Promise.resolve({ ok: true, url: hit.url });
      if (pending.has(key)) return pending.get(key);
      var p = new Promise(function (resolve) { queue.push({ key: key, resolve: resolve }); if (!timer) timer = setTimeout(flush, BATCH_MS); });
      pending.set(key, p); p.then(function () { pending.delete(key); }, function () { pending.delete(key); }); return p;
    }

    /** Returns a Response for a premium address, or null when the request is not premium (or, in transition mode, the file has not been moved yet): the caller then uses the network as usual. */
    async function handle(req, set, base) {
      var url = new URL(req.url), key = resolve(url.pathname, set, base);
      if (!key) return null;
      var nav = isNavigation(req), strict = deps.mode === "strict";
      if (req.method !== "GET" && req.method !== "HEAD") return deny(405, "method_not_allowed", false);
      var l = await link(key);
      if (!l.ok && l.status === 404 && !strict) return null;                       /* not moved yet: the public copy still serves it (transition only) */
      if (!l.ok) {
        if (l.status === 401) return deny(401, "sign_in_required", nav, deps.loginUrl);
        if (l.status === 402 || l.status === 403) return deny(l.status, l.error || "subscription_required", nav, deps.loginUrl);
        if (l.status === 404) return deny(404, "not_found", false);
        return deny(503, "try_again", false);                                      /* never a public fallback after a failure */
      }
      var range = req.headers && req.headers.get && req.headers.get("range"), tries = 0, up;
      for (;;) {
        stats.upstreamFetches++;
        try { up = await deps.fetch(l.url, { method: "GET", credentials: "omit", cache: "no-store", headers: range ? { Range: range } : {} }); } catch (e) { return deny(503, "try_again", false); }
        if ((up.status === 400 || up.status === 401 || up.status === 403) && tries++ === 0) {   /* the link expired between issue and use: ask again once (this re-checks entitlement) */
          cache.delete(key); l = await link(key);
          if (!l.ok) return deny(l.status === 404 ? 404 : l.status === 401 || l.status === 402 || l.status === 403 ? l.status : 503, l.error || "try_again", nav && l.status !== 404 && l.status < 500, deps.loginUrl);
          continue;
        }
        break;
      }
      if (up.status !== 200 && up.status !== 206) return deny(up.status === 404 ? 404 : 502, up.status === 404 ? "not_found" : "bad_upstream", false);
      var h = Object.assign({}, NO_STORE, { "Content-Type": mimeFor(key), "Accept-Ranges": "bytes" });   /* the type comes from OUR table: private storage serves pages as text/plain */
      ["content-length", "content-range", "etag", "last-modified"].forEach(function (n) { var v = up.headers.get(n); if (v) h[n] = v; });
      return new Response(req.method === "HEAD" ? null : up.body, { status: up.status, headers: h });
    }
    return { handle: handle, link: link, forget: forget, stats: stats, cacheSize: function () { return cache.size; } };
  }
  return { create: create, resolve: resolve, normalize: normalize, mimeFor: mimeFor, isNavigation: isNavigation, deny: deny, MIME: MIME, LINK_CACHE_MS: LINK_CACHE_MS, BATCH_MAX: BATCH_MAX };
});
