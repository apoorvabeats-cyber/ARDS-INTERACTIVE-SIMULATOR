/* Critical Care Universe: premium content gateway, page side - RETIRED for now.
   Premium files are still served from their public addresses, so no service worker is registered. This script only removes a gateway worker that an
   earlier visit installed (and reloads the page once if that worker was controlling it), then offers the same small API the sign-in page expects.
   The registering version is kept in supabase/premium/gateway.phase2.js for the premium migration. */
(function () {
  "use strict";
  if (window.__ccuGatewayLoaded) return;
  window.__ccuGatewayLoaded = true;
  try {
    if ("serviceWorker" in navigator && navigator.serviceWorker.getRegistrations) {
      var controlled = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.getRegistrations().then(function (list) {
        var gone = [];
        list.forEach(function (r) {
          try { var w = r.active || r.waiting || r.installing; if (w && /ccu-gateway-sw\.js/.test(w.scriptURL)) gone.push(r.unregister()); } catch (e) {}
        });
        if (!gone.length) return;
        Promise.all(gone).then(function () {
          try { if (controlled && !sessionStorage.getItem("ccu-gw-retired")) { sessionStorage.setItem("ccu-gw-retired", "1"); location.reload(); } } catch (e) {}
        }, function () {});
      }).catch(function () {});
    }
  } catch (e) {}
  window.ccuGateway = {
    ready: function () { return Promise.resolve(); },
    controlled: function () { return Promise.resolve(false); },
    signedOut: function () {}
  };
})();
