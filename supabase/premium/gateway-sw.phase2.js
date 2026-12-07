/* PHASE 2 COPY of the gateway worker. To bring the gateway back, restore this file as /ccu-gateway-sw.js (its importScripts paths are relative to the site root) after the premium migration, and re-register it from the page. */
/* Critical Care Universe: premium content gateway (service worker).
   Registered by the public landing page. Requests for premium addresses (listed in critical-care-universe/auth/premium-manifest.json) are answered here,
   from private storage, only for an account whose entitlement the SERVER has just confirmed. Everything else passes straight through to the network.
   Holds no secret: the person's own session token is handed over by the page on request and kept in memory for seconds. See supabase/PREMIUM-CONTENT-ARCHITECTURE.md. */
"use strict";
importScripts("./critical-care-universe/auth/gateway-core.js");
var BASE = new URL(self.registration.scope).pathname, MANIFEST_URL = new URL("./critical-care-universe/auth/premium-manifest.json", self.registration.scope).href;
var LOGIN = new URL("./critical-care-universe/", self.registration.scope).href;
var manifest = null, manifestAt = 0, loading = null, gateway = null;

function loadManifest() {
  if (manifest && Date.now() - manifestAt < 300000) return Promise.resolve(manifest);
  if (!loading) loading = fetch(MANIFEST_URL, { cache: "no-store", credentials: "omit" }).then(function (r) { if (!r.ok) throw new Error("manifest " + r.status); return r.json(); }).then(function (j) {
    manifest = { set: new Set(j.paths || []), mode: j.mode === "strict" ? "strict" : "transition" }; manifestAt = Date.now();
    gateway = CCUGateway.create({ fetch: function (u, o) { return fetch(u, o); }, now: Date.now, getCredentials: askPage, loginUrl: LOGIN, mode: manifest.mode }); return manifest;
  }).catch(function () { return manifest; }).then(function (m) { loading = null; return m; });
  return loading;
}
/** The session token comes from an open page of this site (they hold the sign-in); this worker never stores it. */
async function askPage() {
  var all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (var i = 0; i < all.length; i++) {
    var c = await new Promise(function (resolve) {
      var ch = new MessageChannel(), t = setTimeout(function () { resolve(null); }, 1500);
      ch.port1.onmessage = function (ev) { clearTimeout(t); resolve(ev.data && ev.data.token ? ev.data : null); };
      try { all[i].postMessage({ type: "ccu-gateway:credentials" }, [ch.port2]); } catch (e) { clearTimeout(t); resolve(null); }
    });
    if (c) return c;
  }
  return null;
}
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener("message", function (e) { if (e.data && e.data.type === "ccu-gateway:signed-out" && gateway) gateway.forget(); });
self.addEventListener("fetch", function (e) {
  var req = e.request, url; try { url = new URL(req.url); } catch (x) { return; }
  if (url.origin !== self.location.origin || url.pathname.indexOf(BASE) !== 0) return;
  if (manifest && !manifest.set.has(CCUGateway.resolve(url.pathname, manifest.set, BASE) || "\u0000")) return;        /* known and not premium: do not touch it */
  e.respondWith((async function () {
    var m = await loadManifest();
    if (!m) return fetch(req);
    var r = await gateway.handle(req, m.set, BASE);
    return r || fetch(req);
  })());
});
