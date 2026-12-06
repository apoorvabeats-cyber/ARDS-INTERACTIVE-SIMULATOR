/* Critical Care Universe: protected file delivery.
   window.ccuAssets.url(path, publicUrl) -> Promise<string>
   path       the file's address relative to the repository root, for example "critical-care-universe/universe/videos/9ae30927.mp4"
   publicUrl  where the file is served from today
   A file listed in auth/protected-assets.json has been moved to private storage: its address is then a short-lived signed link that the server issues
   only to an account with access. A file that is not listed is returned at its public address, so nothing breaks while files are being moved.
   If the server refuses (trial over, subscription ended, trial not running) the promise rejects and the access screen is shown.
   If the file is not in private storage yet, or the function is not deployed (HTTP 404), the public address is used, so a half-finished move breaks nothing. */
(function () {
  "use strict";
  var me = document.currentScript, HERE = new URL("./", me && me.src ? me.src : location.href).href;
  var manifest = null, cache = {};
  function access() { try { if (window.ccuAccess) return window.ccuAccess; } catch (e) {} try { return window.top.ccuAccess || null; } catch (e) { return null; } }
  function load() {
    if (!manifest) manifest = fetch(HERE + "protected-assets.json", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : { protected: [] }; }).then(function (j) { var s = {}; (j.protected || []).forEach(function (p) { s[p] = 1; }); return s; }, function () { return {}; });
    return manifest;
  }
  function denied(status) {
    var A = access(); if (!A) return;
    A.entitle().then(function (e) { if (e && e.access) A.run(e); });          /* shows the subscription screen when the account no longer has access */
  }
  var api = {
    isProtected: function (path) { return load().then(function (s) { return !!s[path]; }); },
    url: function (path, publicUrl) {
      return load().then(function (set) {
        if (!set[path]) return publicUrl;
        var hit = cache[path]; if (hit && hit.until > Date.now()) return hit.url;
        var A = access(); if (!A || !A.call) return Promise.reject(Object.assign(new Error("not_signed_in"), { code: "not_signed_in" }));
        return A.call("get-asset-url", { path: path }).then(function (r) {
          var u = r.data && r.data.urls && r.data.urls[path];
          if (r.ok && u) { cache[path] = { url: u, until: Date.now() + 240000 }; return u; }
          if (r.status === 404) return publicUrl;                                  /* not moved yet, or the function is not deployed: keep working */
          if (r.status === 402 || r.status === 403) denied(r.status);
          var code = (r.data && r.data.error) || (r.network ? "network" : "unavailable");
          return Promise.reject(Object.assign(new Error(code), { code: code, status: r.status }));
        });
      });
    }
  };
  window.ccuAssets = api;
})();
