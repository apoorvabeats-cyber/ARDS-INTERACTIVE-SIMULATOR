/* PHASE 2 COPY of the page-side gateway script. To bring the gateway back, restore this file as critical-care-universe/auth/gateway.js together with ccu-gateway-sw.js. */
/* Critical Care Universe: premium content gateway, page side.
   Registers the service worker (ccu-gateway-sw.js at the site root) and hands it the signed-in person's session when it asks, so that it can obtain
   short-lived links from the server. Safe to load anywhere: with no service worker support or no sign-in nothing happens and nothing breaks. */
(function () {
  "use strict";
  if (!("serviceWorker" in navigator) || window.__ccuGatewayLoaded) return;
  window.__ccuGatewayLoaded = true;
  var me = document.currentScript, HERE = new URL("./", me && me.src ? me.src : location.href).href, SW = new URL("../../ccu-gateway-sw.js", HERE).href, SCOPE = new URL("../../", HERE).href;
  function access() { try { if (window.ccuAccess) return window.ccuAccess; } catch (e) {} try { return window.top.ccuAccess || null; } catch (e) { return null; } }
  navigator.serviceWorker.addEventListener("message", function (ev) {
    if (!ev.data || ev.data.type !== "ccu-gateway:credentials" || !ev.ports || !ev.ports[0]) return;
    var A = access(); if (!A || !A.credentials) return ev.ports[0].postMessage(null);
    A.credentials().then(function (c) { ev.ports[0].postMessage(c || null); }, function () { ev.ports[0].postMessage(null); });
  });
  window.ccuGateway = {
    ready: function () { return navigator.serviceWorker.register(SW, { scope: SCOPE, updateViaCache: "none" }).then(function () { return navigator.serviceWorker.ready; }); },
    /* Resolves once this page is controlled by the gateway (the first visit installs it a moment after the page loads), or after a few seconds so a browser without service workers still proceeds. */
    controlled: function () {
      return new Promise(function (res) {
        var done = false, fin = function () { if (!done) { done = true; res(!!navigator.serviceWorker.controller); } };
        if (navigator.serviceWorker.controller) return fin();
        navigator.serviceWorker.addEventListener("controllerchange", fin);
        window.ccuGateway.ready().then(function () { if (navigator.serviceWorker.controller) fin(); }, fin);
        setTimeout(fin, 6000);
      });
    },
    signedOut: function () { try { if (navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ type: "ccu-gateway:signed-out" }); } catch (e) {} }
  };
  window.ccuGateway.ready().catch(function () { /* blocked or unsupported: premium pages then simply do not open until it works */ });
})();
