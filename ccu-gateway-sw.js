/* Critical Care Universe: premium content gateway (service worker) - RETIRED.
   Premium files are still served from their public addresses, so the gateway has nothing to do yet, and in this state it blocked the intro script.
   This worker does one thing: it removes itself (and any older copy of the gateway) from the browser and reloads the open pages once.
   It has no fetch handler, so it never touches a request. The gateway code is kept for the premium migration in supabase/premium/gateway-sw.phase2.js. */
"use strict";
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  e.waitUntil((async function () {
    try { await self.registration.unregister(); } catch (x) {}
    try {
      var all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      all.forEach(function (c) { try { c.navigate(c.url); } catch (x) {} });
    } catch (x) {}
  })());
});
