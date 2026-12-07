#!/usr/bin/env python3
"""Trust-boundary scenarios for the premium gateway, in a REAL Chromium with the REAL service worker (automated browser tests: NOT real-device tests).
Each scenario is run against the two deployment states and says which one it speaks for:
  STRICT      premium files are gone from the public site (404) and the gateway manifest says "strict": the state after the migration is finished.
  TRANSITION  public copies still exist and the manifest says "transition": the state of the repository today.
The point of the file is to SHOW, not assume, where a premium file can be obtained without a fresh server decision. Run: python3 tests/access/gateway-boundary-browser.py [filter]
"""
import importlib.util, json, os, re, sys, tempfile, time, traceback, urllib.parse, shutil
sys.path.insert(0, os.path.dirname(__file__))
spec = importlib.util.spec_from_file_location("gb", os.path.join(os.path.dirname(__file__), "gateway-browser.py")); gb = importlib.util.module_from_spec(spec); spec.loader.exec_module(gb)
from playwright.sync_api import sync_playwright
B, SITE, PREMIUM, disk_sha = gb.B, gb.SITE, gb.PREMIUM, gb.disk_sha
gb.SRV.handle_error = lambda *a: None                                           # a browser that aborts a large download is not an error here
STATE = {"strict": True}
gb.hidden = lambda rel: STATE["strict"] and rel in PREMIUM                       # the static site: premium files exist only in TRANSITION
PAGE, JS, GLB = gb.PAGE_HTML, gb.JS, gb.GLB
SCEN = []
OVERRIDE = {"sw": None, "n": 0}
_send_head = gb.Site.send_head
def _patched(self):
    if OVERRIDE["sw"] is not None and self.path.split("?")[0] == "/ccu-gateway-sw.js":
        OVERRIDE["n"] += 1; body = OVERRIDE["sw"]; self.send_response(200); self.send_header("Content-Type", "text/javascript"); self.send_header("Cache-Control", "no-store"); self.send_header("Content-Length", str(len(body))); self.end_headers(); return __import__("io").BytesIO(body)
    return _send_head(self)
gb.Site.send_head = _patched


def manifest_route(strict):
    def h(route, req):
        m = json.load(open(os.path.join(gb.ROOT, "critical-care-universe/auth/premium-manifest.json"))); m["mode"] = "strict" if strict else "transition"
        route.fulfill(status=200, headers={"Content-Type": "application/json", "Cache-Control": "no-store"}, body=json.dumps(m))
    return h


class Env2:
    def __init__(self, pw, fake, strict=True, session=True, sw="allow", persistent=None):
        STATE["strict"] = strict; self.fake = fake; self.pw = pw
        kw = dict(viewport={"width": 390, "height": 844}, service_workers=sw)
        if persistent:
            self.ctx = pw.chromium.launch_persistent_context(persistent, **kw); self.browser = None
        else:
            self.browser = pw.chromium.launch(); self.ctx = self.browser.new_context(**kw)
        if session:
            self.ctx.add_init_script("try{if(!sessionStorage.getItem('seeded')){sessionStorage.setItem('seeded','1');localStorage.setItem('ccu-beta-auth', %s)}}catch(e){}" % json.dumps(json.dumps(B.SESSION)))
        self.ctx.route(B.SB + "/**", fake.handle); self.ctx.route(gb.SIGNED + "/**", fake.storage)
        self.ctx.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!.*supabase\.co)(?!signed\.example).*"), lambda r, q: r.abort())
        self.ctx.route("**/auth/premium-manifest.json", manifest_route(strict))
        self.page = self.ctx.new_page(); self.errors = []; self.page.on("pageerror", lambda e: self.errors.append(str(e)[:160]))

    def controlled(self, p=None):
        p = p or self.page; p.wait_for_function("navigator.serviceWorker && navigator.serviceWorker.controller !== null", timeout=15000)

    def landing(self, p=None):
        p = p or self.page; p.goto(SITE + "/critical-care-universe/", wait_until="domcontentloaded"); self.controlled(p); return p

    def get(self, path, p=None, headers=None):
        p = p or self.page
        return p.evaluate("""async ([u, h]) => { try { const r = await fetch(u, {headers: h || {}, cache: 'no-store'}); const b = new Uint8Array(await r.arrayBuffer());
            const d = await crypto.subtle.digest('SHA-256', b); return {status: r.status, len: b.length, sha: Array.from(new Uint8Array(d)).map(x => x.toString(16).padStart(2, '0')).join(''), type: r.headers.get('content-type')}; } catch (e) { return {error: String(e)}; } }""", [path, headers])

    def close(self):
        try: self.ctx.close()
        finally:
            if self.browser: self.browser.close()


def scen(fn): SCEN.append(fn); return fn
P = lambda rel: "/" + urllib.parse.quote(rel)
def gives_bytes(r, rel): return r.get("status") == 200 and r.get("sha") == disk_sha(rel)
def nav_shows_premium(page): return "ABG Photo Interpreter" in (page.title() or "") or "ABG Photo Interpreter" in page.content()[:6000]
def landed(page): page.wait_for_function("location.pathname.indexOf('/critical-care-universe/') === 0", timeout=20000)


# 1 ----------------------------------------------------------------- first visit, before the service worker is installed / controls the page
@scen
def b01_first_visit_direct_url_STRICT_never_shows_the_page(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True, session=False); e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); landed(e.page)
    assert not nav_shows_premium(e.page) and not f.storage_hits and f.count("get-asset-url") == 0; e.close()

@scen
def b02_first_visit_direct_url_TRANSITION_IS_NOT_PROTECTED_the_public_copy_serves_anonymous_browsers(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=False, session=False); e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded")
    assert nav_shows_premium(e.page), "expected: until the public copies are removed, a first-time browser is served the page with no sign-in at all"
    assert f.count("get-asset-url") == 0, "no server decision was involved"; e.close()

@scen
def b03_page_that_the_gateway_does_not_control_gets_no_bytes_STRICT_but_gets_the_public_copy_in_TRANSITION(pw):
    for strict in (True, False):
        f = gb.Gate(access="paid"); e = Env2(pw, f, strict=strict, session=False)
        e.page.goto(SITE + "/critical-care-universe/legal/privacy.html", wait_until="domcontentloaded")       # a public page that never registers the gateway: its requests are uncontrolled
        assert e.page.evaluate("navigator.serviceWorker.controller === null")
        r = e.get(P(JS)); got = gives_bytes(r, JS)
        assert got == (not strict), ("strict" if strict else "transition", r)
        e.close()

# 2 ----------------------------------------------------------------- new tab, incognito, workers disabled, unregister, clear site data, restart
@scen
def b04_new_tab_is_controlled_and_checked_again_STRICT(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True); e.landing(); n0 = f.count("get-asset-url")
    t2 = e.ctx.new_page(); t2.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); assert "ABG Photo Interpreter" in t2.title()
    assert f.count("get-asset-url") > n0, "the new tab triggered its own server check"; e.close()

@scen
def b05_private_window_without_a_session_gets_nothing_STRICT(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True, session=False); e.page.goto(SITE + "/" + JS, wait_until="domcontentloaded")
    e.page.wait_for_timeout(2500); assert not f.storage_hits and f.count("get-asset-url") == 0; e.close()

@scen
def b06_service_workers_disabled_gets_nothing_STRICT_but_the_public_copy_in_TRANSITION(pw):
    for strict in (True, False):
        f = gb.Gate(access="paid"); e = Env2(pw, f, strict=strict, sw="block"); e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); e.page.wait_for_timeout(1500)
        assert nav_shows_premium(e.page) == (not strict), ("strict" if strict else "transition"); assert not f.storage_hits and f.count("get-asset-url") == 0; e.close()

@scen
def b07_unregistering_the_worker_then_reloading_gives_no_bytes_STRICT(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True); e.landing(); assert e.get(P(JS))["status"] == 200
    e.page.evaluate("navigator.serviceWorker.getRegistrations().then(rs => Promise.all(rs.map(r => r.unregister())))"); e.page.wait_for_timeout(500)
    e.page.goto(SITE + "/critical-care-universe/legal/privacy.html", wait_until="domcontentloaded")          # a reload of a public page: no gateway any more
    n = len(f.storage_hits); r = e.get(P(JS)); assert not gives_bytes(r, JS) and len(f.storage_hits) == n, r; e.close()

@scen
def b08_clearing_site_data_removes_the_session_and_the_worker_STRICT(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True); e.landing(); assert e.get(P(JS))["status"] == 200
    cdp = e.ctx.new_cdp_session(e.page); cdp.send("Storage.clearDataForOrigin", {"origin": SITE, "storageTypes": "all"}); e.page.evaluate("localStorage.clear()")
    e.ctx.clear_cookies(); n = len(f.storage_hits)
    p2 = e.ctx.new_page(); p2.add_init_script("localStorage.removeItem('ccu-beta-auth')"); p2.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); p2.wait_for_timeout(3000)
    assert len(f.storage_hits) == n and "ABG Photo Interpreter" not in (p2.title() or ""), "after clearing site data nothing premium is shown"; e.close()

@scen
def b09_browser_restart_and_restored_tab_never_shows_content_without_a_new_server_check_STRICT(pw):
    d = tempfile.mkdtemp(prefix="ccu-prof-"); f = gb.Gate(access="paid")
    e = Env2(pw, f, strict=True, persistent=d); e.landing(); assert e.get(P(JS))["status"] == 200; e.close()
    n_calls = f.count("get-asset-url"); n_hits = len(f.storage_hits)
    e2 = Env2(pw, f, strict=True, persistent=d)                                  # a restart: same profile (session in storage, worker registered), a restored tab on a premium URL
    e2.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); e2.page.wait_for_timeout(2500)
    shown = nav_shows_premium(e2.page)
    if shown: assert f.count("get-asset-url") > n_calls and len(f.storage_hits) > n_hits, "content shown, so a fresh server check and a fresh link must have happened"
    print("      restored premium tab after restart:", "opened (fresh server check made)" if shown else "sent to the landing page (fail closed; needs one more tap)")
    e2.close(); shutil.rmtree(d, ignore_errors=True)

# 3 ----------------------------------------------------------------- sessions
@scen
def b10_expired_authentication_session_stops_new_links_and_navigation_goes_to_sign_in(pw):
    f = gb.Gate(access="paid"); f.link_ttl = 1; e = Env2(pw, f, strict=True); e.landing(); assert e.get(P(JS))["status"] == 200
    orig = f.handle
    def expired(route, req):
        if "/functions/v1/get-asset-url" in req.url: return route.fulfill(status=401, headers={"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"}, body='{"error":"unauthenticated"}')
        return orig(route, req)
    e.ctx.route(B.SB + "/functions/v1/get-asset-url", expired); e.page.wait_for_timeout(5600)         # the cached link (5 s minimum) has lapsed
    assert e.get(P(JS))["status"] == 401; e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); landed(e.page); assert not nav_shows_premium(e.page); e.close()

@scen
def b11_sign_out_during_an_active_session_ends_access_immediately_for_files_and_pages(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True); e.landing(); e.page.wait_for_function("!!(window.ccuAuth && window.ccuAuth.signOut)", timeout=30000); assert e.get(P(GLB))["status"] == 200
    e.page.evaluate("setTimeout(function(){window.ccuAuth.signOut()},400)"); e.page.wait_for_timeout(3500); e.controlled()                  # the app's own sign-out: tells the worker, clears the session, returns to the landing page
    n = len(f.storage_hits); r = e.get(P(GLB)); assert r["status"] == 401 and r["len"] < 100, r
    e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); landed(e.page); assert not nav_shows_premium(e.page) and len(f.storage_hits) == n; e.close()

# 4 ----------------------------------------------------------------- worker lifecycle
@scen
def b12_worker_update_activates_and_the_new_worker_enforces_the_same_rules(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True); e.landing(); assert e.get(P(JS))["status"] == 200
    src = open(os.path.join(gb.ROOT, "ccu-gateway-sw.js"), "rb").read(); OVERRIDE["sw"] = src + b"\n// build 2\n"; OVERRIDE["n"] = 0
    old = e.page.evaluate("navigator.serviceWorker.controller.scriptURL")
    e.page.evaluate("navigator.serviceWorker.getRegistration('/').then(r => r.update())"); e.page.wait_for_timeout(3000)
    assert OVERRIDE["n"] >= 1, "the update check fetched the worker again"; OVERRIDE["sw"] = None
    assert e.get(P(JS))["status"] == 200, "still served after the update"
    f.access = "none"; e.page.wait_for_timeout(31500); assert e.get(P(GLB))["status"] == 402, "the new worker enforces the entitlement"
    e2 = Env2(pw, gb.Gate(access="paid"), strict=True, session=False); e2.landing(); assert e2.get(P(JS))["status"] == 401; e2.close(); e.close()

@scen
def b13_a_worker_registered_with_a_narrower_scope_does_not_open_anything_and_the_404_bootstrap_repairs_it(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True, session=False)
    e.page.goto(SITE + "/critical-care-universe/legal/privacy.html", wait_until="domcontentloaded")
    e.page.evaluate("navigator.serviceWorker.register('/ccu-gateway-sw.js', {scope: '/critical-care-universe/legal/'}).then(() => navigator.serviceWorker.ready)"); e.page.wait_for_timeout(1500)
    r = e.get(P(PAGE)); assert r.get("status") == 404 and "FILE" not in str(r), "outside the narrow scope: no worker, and the public site has nothing (strict)"
    e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); landed(e.page)
    assert e.page.evaluate("navigator.serviceWorker.getRegistration('/').then(r => !!r)"), "the bootstrap installed the root-scope worker"; assert not f.storage_hits; e.close()

@scen
def b14_the_404_bootstrap_retries_once_and_cannot_loop(pw):
    f = gb.Gate(access="paid"); e = Env2(pw, f, strict=True, session=False); hits = []
    e.page.on("request", lambda r: hits.append(r.url) if r.is_navigation_request() else None)
    e.page.goto(SITE + "/" + PAGE, wait_until="domcontentloaded"); landed(e.page); n = len([u for u in hits if PAGE in u])
    assert n <= 3, ("premium URL navigated %d times" % n)
    e.page.goto(SITE + "/no-such-premium-looking-page.html", wait_until="domcontentloaded")
    e.page.wait_for_function("document.getElementById('m') && /not found/i.test(document.getElementById('m').textContent)", timeout=15000); e.close()

# 5 ----------------------------------------------------------------- the original public URLs
@scen
def b15_original_public_urls_STRICT_404_TRANSITION_served_without_sign_in(pw):
    for strict in (True, False):
        STATE["strict"] = strict; bad = []
        for rel in [PAGE, JS, GLB, gb.MP4, gb.JPG, gb.AUDIO]:
            try:
                from urllib.request import urlopen; code = urlopen(SITE + P(rel)).status
            except Exception as ex: code = getattr(ex, "code", 0)
            if code == 200: bad.append(rel)
        assert (len(bad) == 0) == strict, ("strict" if strict else "transition", bad)

def main():
    only = sys.argv[1] if len(sys.argv) > 1 else ""; ok = fail = 0
    with sync_playwright() as pw:
        for fn in SCEN:
            if only and only not in fn.__name__: continue
            t0 = time.time()
            try: fn(pw); ok += 1; print(f"PASS {fn.__name__} ({time.time()-t0:.1f}s)")
            except Exception: fail += 1; print(f"FAIL {fn.__name__}\n" + "".join(traceback.format_exc().splitlines(True)[-6:]))
    print(f"\n{ok} passed, {fail} failed"); sys.exit(1 if fail else 0)

if __name__ == "__main__": main()
