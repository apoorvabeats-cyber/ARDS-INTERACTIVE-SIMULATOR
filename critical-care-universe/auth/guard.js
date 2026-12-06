/* Critical Care Universe: page guard.
   Add ONE line to the <head> of an app page:  <script src="../auth/guard.js"></script>   (path relative to that page)
   It keeps the page covered until the server confirms the signed-in account may use the app (paid, beta, or free trial), counts free-trial
   time while the page is open in the foreground, and shows the subscription screen when access has ended.
   It does nothing when the page is shown inside another page (the parent page already guards it).
   HONEST LIMIT: this is a front-end check on a static site. The page's files are still public URLs; see supabase/README-access.md. */
(function () {
  "use strict";
  try { if (window.top !== window.self) return; } catch (e) { return; }
  var me = document.currentScript, AUTH = new URL("./", me && me.src ? me.src : location.href).href, ROOT = new URL("../", AUTH).href;
  var cover = document.createElement("div");
  cover.style.cssText = "position:fixed;inset:0;z-index:2147483500;background:#050a14;color:#a9b8c6;display:flex;align-items:center;justify-content:center;font:600 14px Figtree,system-ui,sans-serif";
  cover.textContent = "Checking your access…";
  (document.documentElement).appendChild(cover);

  function load(src) { return new Promise(function (res, rej) { var s = document.createElement("script"); s.src = src; s.async = false; s.onload = res; s.onerror = function () { rej(new Error(src)); }; document.head.appendChild(s); }); }
  function problem(text) {
    cover.innerHTML = '<div style="max-width:340px;text-align:center;padding:20px"><p style="margin:0 0 14px">' + text + '</p><button type="button" id="gRetry" style="min-height:44px;padding:0 18px;border-radius:12px;border:1px solid #2ceaff;background:rgba(44,234,255,.12);color:#fff;font:700 14px Figtree,sans-serif">Try again</button> <a href="' + ROOT + '" style="color:#7fd4e6;margin-left:10px">Back to the app</a></div>';
    cover.querySelector("#gRetry").onclick = function () { location.reload(); };
  }
  function toRoot() { location.replace(ROOT); }

  (async function () {
    try {
      await load(AUTH + "config.js"); await load(AUTH + "vendor/supabase.js"); await load(AUTH + "access.js");
      var cfg = window.CCU_AUTH_CONFIG || {}; cfg.appRoot = ROOT;
      if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || !window.supabase) return problem("This page could not check your access.");
      var sb = window.supabase.createClient(String(cfg.supabaseUrl).replace(/\/$/, ""), cfg.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "ccu-beta-auth" } });
      var g = await sb.auth.getSession(); if (!g.data || !g.data.session) return toRoot();
      var A = window.ccuAccess;
      A.init({ sb: sb, cfg: cfg, signOut: async function () { try { await A.pause(); } catch (e) {} try { await sb.auth.signOut({ scope: "local" }); } catch (e) {} toRoot(); } });
      var e = await A.entitle();
      if (e.authExpired || e.unverified) return toRoot();
      if (e.legacy) {                                    /* the access functions are not deployed yet: the earlier beta rule applies */
        var r = await sb.from("beta_access").select("access_status").eq("user_id", g.data.session.user.id).maybeSingle();
        if (r.data && r.data.access_status === "approved") { cover.remove(); return; }
        return toRoot();
      }
      if (e.error) return problem(e.network ? "We cannot reach the server. Check your connection." : "We could not check your access just now.");
      cover.remove();
      var isHome = !!document.querySelector("[data-ccu-home]") || /\/(home|home-preview|shell)\/[^/]*$/.test(location.pathname);
      A.run(e, { startNow: !isHome });                   /* opening an app page other than Home is itself use of the free trial; Home starts it on the first button tap */
    } catch (err) { problem("This page could not check your access."); }
  })();
})();
