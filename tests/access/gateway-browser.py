#!/usr/bin/env python3
"""Browser tests for the premium content gateway: a REAL Chromium with the REAL service worker, the real pages and scripts, a fake server, and fake private storage.

The static web server here behaves like the deployed site AFTER the move: every premium file is gone from it (404), exactly as if the public copies had been deleted.
So anything a page or test receives came through the gateway, from the fake private storage, only after the fake server approved the account.
These prove what the browser and the gateway do with each server answer. They do not prove the real Supabase, the real GitHub Pages or the real iPhone/Android browsers
(see supabase/PREMIUM-LIVE-VERIFICATION.md). Run:  python3 tests/access/gateway-browser.py [name-filter]
"""
import functools, hashlib, http.server, json, os, re, socketserver, sys, threading, time, traceback, urllib.parse
from urllib.request import urlopen, Request
from urllib.error import HTTPError
sys.path.insert(0, os.path.dirname(__file__))
import browser as B                                    # the existing fake server for the access functions (it also starts its own static server on another port; unused here)
from playwright.sync_api import sync_playwright

ROOT = B.ROOT
PORT = 8793
SITE = f"http://127.0.0.1:{PORT}"
MANIFEST = json.load(open(os.path.join(ROOT, "critical-care-universe/auth/premium-manifest.json")))
PREMIUM = set(MANIFEST["paths"])
SIGNED = "https://signed.example"


def hidden(rel):
    return rel in PREMIUM


class Site(http.server.SimpleHTTPRequestHandler):
    """The public website after the move: premium files do not exist here. GitHub Pages answers a missing address with 404.html."""
    def log_message(self, *a):
        pass

    def send_head(self):
        path = urllib.parse.unquote(self.path.split("?")[0].split("#")[0])
        rel = path.lstrip("/")
        fs = os.path.join(ROOT, rel)
        if os.path.isdir(fs):
            if not path.endswith("/"):
                self.send_response(301); self.send_header("Location", path + "/"); self.end_headers(); return None
            rel = rel + "index.html"
        if hidden(rel) or not os.path.isfile(os.path.join(ROOT, rel)):
            body = open(os.path.join(ROOT, "404.html"), "rb").read()
            self.send_response(404); self.send_header("Content-Type", "text/html"); self.send_header("Content-Length", str(len(body))); self.end_headers()
            return __import__("io").BytesIO(body)
        return super().send_head()


socketserver.TCPServer.allow_reuse_address = True
SRV = socketserver.ThreadingTCPServer(("127.0.0.1", PORT), functools.partial(Site, directory=ROOT))
threading.Thread(target=SRV.serve_forever, daemon=True).start()


class Gate(B.Fake):
    """The access fake, with get-asset-url answering like the real function (batches, per-file links, entitlement first) and fake private storage behind the links."""
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.link_ttl = 60
        self.issued = {}
        self.storage_hits, self.storage_denied, self.asset_calls = [], [], []
        self.sign_serial = 0

    def verdict(self):
        if self.access == "none" or (self.access == "trial" and self.left() <= 0):
            return 402, "subscription_required"
        if self.access == "trial" and not self.running:
            return 403, "trial_not_running"
        return 200, None

    def handle(self, route, req):
        if "/functions/v1/get-asset-url" in req.url and req.method == "POST":
            cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Content-Type": "application/json"}
            body = json.loads(req.post_data or "{}")
            paths = body.get("paths") or ([body["path"]] if body.get("path") else [])
            self.calls.append(("get-asset-url", body)); self.asset_calls.append(list(paths))
            auth = req.headers.get("authorization", "")
            if auth != "Bearer " + B.JWT:
                return route.fulfill(status=401, headers=cors, body=json.dumps({"error": "unauthorized"}))
            st, err = self.verdict()
            if st != 200:
                return route.fulfill(status=st, headers=cors, body=json.dumps({"error": err}))
            urls = {}
            for p in paths:
                if p in PREMIUM:
                    self.sign_serial += 1
                    n = self.sign_serial
                    self.issued[n] = time.time() + self.link_ttl
                    urls[p] = f"{SIGNED}/{urllib.parse.quote(p)}?n={n}"
            if not urls:
                return route.fulfill(status=404, headers=cors, body=json.dumps({"error": "not_found"}))
            return route.fulfill(status=200, headers=cors, body=json.dumps({"ok": True, "expiresInSeconds": self.link_ttl, "urls": urls}))
        return super().handle(route, req)

    def storage(self, route, req):
        cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges"}
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors)
        u = urllib.parse.urlparse(req.url)
        rel = urllib.parse.unquote(u.path.lstrip("/"))
        n = int((urllib.parse.parse_qs(u.query).get("n") or ["0"])[0])
        if n not in self.issued or self.issued[n] < time.time() or rel not in PREMIUM:
            self.storage_denied.append(rel)
            return route.fulfill(status=400, headers=cors, body=json.dumps({"error": "InvalidJWT"}))
        data = open(os.path.join(ROOT, rel), "rb").read()
        self.storage_hits.append(rel)
        h = {**cors, "Content-Type": "text/plain"}                               # real private storage serves pages as text/plain
        rng = req.headers.get("range")
        if rng:
            m = re.match(r"bytes=(\d+)-(\d*)", rng)
            a = int(m.group(1)); b = int(m.group(2)) if m.group(2) else len(data) - 1
            part = data[a:b + 1]
            return route.fulfill(status=206, headers={**h, "Content-Range": f"bytes {a}-{b}/{len(data)}"}, body=part)
        return route.fulfill(status=200, headers=h, body=data)


class Env:
    def __init__(self, pw, fake, session=True):
        self.fake = fake
        self.browser = pw.chromium.launch()
        self.ctx = self.browser.new_context(viewport={"width": 390, "height": 844}, service_workers="allow")
        if session:
            self.ctx.add_init_script("try{localStorage.setItem('ccu-beta-auth', %s)}catch(e){}" % json.dumps(json.dumps(B.SESSION)))
        self.ctx.add_init_script("(function(){var si=window.setInterval;window.setInterval=function(f,t){return si.call(window,f,t===15000?1000:t)}})()")
        self.ctx.route(B.SB + "/**", fake.handle)
        self.ctx.route(SIGNED + "/**", fake.storage)
        self.ctx.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!.*supabase\.co)(?!signed\.example).*"), lambda r, q: r.abort())
        self.page = self.ctx.new_page()
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)[:200]))

    def landing(self):
        self.page.goto(SITE + "/critical-care-universe/", wait_until="domcontentloaded")
        self.page.wait_for_function("navigator.serviceWorker && navigator.serviceWorker.controller !== null", timeout=15000)
        return self.page

    def get(self, path, headers=None):
        """fetch() from the page, returning status, content type, cache-control, length and a SHA-256 of the body."""
        return self.page.evaluate("""async ([p, h]) => { try { const r = await fetch(p, {headers: h || {}, cache: 'no-store'}); const b = new Uint8Array(await r.arrayBuffer());
            const d = await crypto.subtle.digest('SHA-256', b); return {status: r.status, type: r.headers.get('content-type'), cc: r.headers.get('cache-control'), range: r.headers.get('content-range'), len: b.length,
            sha: Array.from(new Uint8Array(d)).map(x => x.toString(16).padStart(2, '0')).join(''), head: new TextDecoder().decode(b.slice(0, 60))}; } catch (e) { return {error: String(e)}; } }""", [path, headers])

    def close(self):
        self.browser.close()


def disk_sha(rel):
    return hashlib.sha256(open(os.path.join(ROOT, rel), "rb").read()).hexdigest()


def pick(ext, smallest=True, prefix=None):
    c = [p for p in PREMIUM if p.endswith(ext) and (not prefix or p.startswith(prefix)) and os.path.isfile(os.path.join(ROOT, p))]
    return sorted(c, key=lambda p: os.path.getsize(os.path.join(ROOT, p)))[0 if smallest else -1]


PAGE_HTML = "ABG_Photo_Interpreter_Simulator.html"
JS = pick(".js", prefix="critical-care-universe/shell/")
GLB, MP4, JPG = pick(".glb"), pick(".mp4"), pick(".jpg")
AUDIO = pick(".mp3")
CASES = [PAGE_HTML, JS, GLB, MP4, JPG, AUDIO]
SCENARIOS = []


def scenario(fn):
    SCENARIOS.append(fn)
    return fn


def wait_until(cond, page, timeout=8.0, what=""):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if cond():
            return True
        page.wait_for_timeout(100)
    raise AssertionError("timed out waiting for " + what)


# ------------------------------------------------------------------ the public tree really has no premium file
@scenario
def g01_the_deployed_tree_has_no_public_copy_of_any_premium_file(pw):
    bad = []
    for p in sorted(PREMIUM):
        try:
            r = urlopen(Request(SITE + "/" + urllib.parse.quote(p)))
            bad.append(p + " -> " + str(r.status))
        except HTTPError as e:
            if e.code != 404:
                bad.append(p + " -> " + str(e.code))
    assert not bad, bad[:5]
    for d in ["neuro/", "sim/", "critical-care-universe/shell/"]:
        try:
            urlopen(SITE + "/" + d); assert False, d + " listed"
        except HTTPError as e:
            assert e.code in (404, 301), d + str(e.code)


# ------------------------------------------------------------------ anonymous
@scenario
def g02_anonymous_direct_page_url_never_shows_the_page_and_ends_at_sign_in(pw):
    f = Gate(access="paid"); e = Env(pw, f, session=False)
    r = e.page.goto(SITE + "/" + PAGE_HTML, wait_until="domcontentloaded")
    e.page.wait_for_function("location.pathname.indexOf('/critical-care-universe/') === 0", timeout=20000)      # 404.html installed the gateway and retried once: refused, sent to sign in
    html = e.page.content()
    assert "ABG Photo Interpreter" not in e.page.title() and "ABG Photo Interpreter" not in html[:5000], "the premium page content was shown"
    assert f.count("get-asset-url") == 0 and not f.storage_hits, "no session: the server was not even asked and storage was never read"
    e.close()


@scenario
def g03_anonymous_direct_file_urls_are_refused_for_every_category(pw):
    f = Gate(access="paid"); e = Env(pw, f, session=False); e.landing()
    for p in CASES:
        r = e.get("/" + urllib.parse.quote(p)); assert r["status"] == 401, (p, r); assert "no-store" in (r["cc"] or ""), r
        assert r["len"] < 100, "no premium bytes: " + p
    assert not f.storage_hits and f.count("get-asset-url") == 0
    e.close()


# ------------------------------------------------------------------ signed in, not entitled
@scenario
def g04_signed_in_without_entitlement_gets_nothing_in_any_category(pw):
    f = Gate(access="none"); e = Env(pw, f); e.landing()
    for p in CASES:
        r = e.get("/" + urllib.parse.quote(p)); assert r["status"] == 402, (p, r)
    assert not f.storage_hits, "storage must never be read for an unentitled account"
    e.close()


@scenario
def g05_unentitled_navigation_is_sent_to_the_app_not_shown_the_page(pw):
    f = Gate(access="none"); e = Env(pw, f); e.landing()
    e.page.goto(SITE + "/" + PAGE_HTML, wait_until="domcontentloaded")
    e.page.wait_for_function("location.pathname.indexOf('/critical-care-universe/') === 0", timeout=15000)
    assert "ABG Photo Interpreter" not in e.page.title()
    assert not f.storage_hits
    e.close()


# ------------------------------------------------------------------ entitled
def entitled(access, **k):
    f = Gate(access=access, **k)
    return f


for _access, _extra in [("paid", {}), ("beta", {}), ("trial", dict(started=True, running=True))]:
    def make(access=_access, extra=_extra):
        def fn(pw):
            f = entitled(access, **extra); e = Env(pw, f); e.landing()
            for p in CASES:
                r = e.get("/" + urllib.parse.quote(p)); assert r["status"] == 200, (access, p, r)
                assert r["sha"] == disk_sha(p), (access, p, "bytes differ from the private copy")
                assert "no-store" in (r["cc"] or ""), r
            h = e.get("/" + PAGE_HTML); assert (h["type"] or "").startswith("text/html"), "pages are served as HTML although storage says text/plain: " + str(h["type"])
            assert e.get("/" + JS)["type"].startswith("text/javascript") and e.get("/" + GLB)["type"] == "model/gltf-binary" and e.get("/" + MP4)["type"] == "video/mp4"
            e.close()
        fn.__name__ = "g06_%s_account_receives_every_category_byte_for_byte" % access
        return fn
    SCENARIOS.append(make())


@scenario
def g07_video_and_audio_range_requests_work_for_streaming(pw):
    f = Gate(access="paid"); e = Env(pw, f); e.landing()
    size = os.path.getsize(os.path.join(ROOT, MP4))
    r = e.get("/" + MP4, {"Range": "bytes=0-99"}); assert r["status"] == 206 and r["len"] == 100 and r["range"] == f"bytes 0-99/{size}", r
    r2 = e.get("/" + MP4, {"Range": "bytes=100-199"}); assert r2["status"] == 206 and r2["len"] == 100 and r2["range"] == f"bytes 100-199/{size}"
    assert r["sha"] != r2["sha"]
    e.close()


@scenario
def g08_a_premium_page_opens_in_the_browser_as_a_real_page_from_a_direct_url(pw):
    f = Gate(access="paid"); e = Env(pw, f); e.landing()
    e.page.goto(SITE + "/" + PAGE_HTML, wait_until="domcontentloaded")
    assert "ABG Photo Interpreter" in e.page.title(), e.page.title()
    assert PAGE_HTML in e.page.url
    e.close()


@scenario
def g09_the_whole_app_still_boots_through_the_gateway_and_loads_premium_scripts(pw):
    f = Gate(access="paid"); e = Env(pw, f)
    seen = []
    e.page.on("response", lambda r: seen.append((r.status, urllib.parse.urlparse(r.url).path)))
    e.page.goto(SITE + "/critical-care-universe/", wait_until="domcontentloaded")
    wait_until(lambda: any(s_ == 200 and p == "/critical-care-universe/assets/startup.js" for s_, p in seen), e.page, 20, "the app start script to be served through the gateway")
    wait_until(lambda: "critical-care-universe/assets/startup.js" in f.storage_hits, e.page, 5, "the start script to come from private storage")
    assert not any(s_ == 404 and p.endswith("startup.js") for s_, p in seen), "first visit: the app must wait for the gateway, not fall to a public 404"
    assert not [x for x in e.errors if "startup" in x]
    e.close()


# ------------------------------------------------------------------ the entitlement is re-checked, links expire, nothing is cached
@scenario
def g10_access_ends_when_the_server_says_so_after_the_short_link_window(pw):
    f = Gate(access="paid"); e = Env(pw, f); e.landing()
    assert e.get("/" + JS)["status"] == 200
    f.access = "none"                                                       # subscription ended / beta revoked / trial over
    e.page.wait_for_timeout(31500)                                           # a link is reused for at most 30 seconds
    r = e.get("/" + GLB); assert r["status"] == 402, r
    r = e.get("/" + JS); assert r["status"] == 402, r
    e.close()


@scenario
def g11_an_expired_link_is_never_replayed_the_gateway_asks_again(pw):
    f = Gate(access="paid"); f.link_ttl = 1; e = Env(pw, f); e.landing()
    assert e.get("/" + JS)["status"] == 200; n1 = f.count("get-asset-url")
    e.page.wait_for_timeout(1600)                                            # the 1-second link has expired in storage; the gateway still has it cached for a moment
    r = e.get("/" + JS); assert r["status"] == 200 and r["sha"] == disk_sha(JS)
    assert f.storage_denied, "storage refused the expired link"
    assert f.count("get-asset-url") > n1, "a fresh link was requested (the server re-checked the account)"
    f.access = "none"; e.page.wait_for_timeout(1600)
    r = e.get("/" + JS); assert r["status"] in (402,), r
    e.close()


@scenario
def g12_nothing_is_kept_in_the_browser_cache_or_cache_api_and_sign_out_ends_access(pw):
    f = Gate(access="paid"); e = Env(pw, f); e.landing()
    assert e.get("/" + JS)["status"] == 200
    keys = e.page.evaluate("caches.keys()"); assert keys == [], keys
    e.page.evaluate("navigator.serviceWorker.controller.postMessage({type:'ccu-gateway:signed-out'})")
    e.page.evaluate("localStorage.clear()")
    r = e.get("/" + JS); assert r["status"] == 401, r
    e.close()


@scenario
def g13_public_pages_and_the_login_flow_are_untouched(pw):
    f = Gate(access="paid"); e = Env(pw, f, session=False); e.landing()
    for p in ["/critical-care-universe/legal/privacy.html", "/critical-care-universe/auth/gate.js", "/critical-care-universe/auth/premium-manifest.json", "/critical-care-universe/index.html"]:
        r = e.get(p); assert r["status"] == 200, (p, r)
    assert f.count("get-asset-url") == 0
    e.close()


@scenario
def g14_a_missing_page_that_is_not_premium_stays_not_found_without_a_loop(pw):
    f = Gate(access="paid"); e = Env(pw, f)
    e.page.goto(SITE + "/definitely-not-a-page.html", wait_until="domcontentloaded")
    e.page.wait_for_function("document.getElementById('m') && /not found/i.test(document.getElementById('m').textContent)", timeout=20000)
    e.close()


@scenario
def g15_many_files_are_requested_in_batches_not_one_server_call_each(pw):
    f = Gate(access="paid"); e = Env(pw, f); e.landing()
    paths = sorted(p for p in PREMIUM if p.endswith(".js") and os.path.getsize(os.path.join(ROOT, p)) < 200000)[:40]
    res = e.page.evaluate("async (ps) => (await Promise.all(ps.map(p => fetch('/' + p).then(r => r.status)))).join(',')", paths)
    assert set(res.split(",")) == {"200"}, res
    assert len(f.asset_calls) <= 6 and all(len(c) <= 20 for c in f.asset_calls), [len(c) for c in f.asset_calls]
    e.close()


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    ok = fail = 0
    with sync_playwright() as pw:
        for fn in SCENARIOS:
            if only and only not in fn.__name__:
                continue
            t0 = time.time()
            try:
                fn(pw); ok += 1; print(f"PASS {fn.__name__} ({time.time()-t0:.1f}s)")
            except Exception:
                fail += 1; print(f"FAIL {fn.__name__}\n" + "".join(traceback.format_exc().splitlines(True)[-6:]))
    print(f"\n{ok} passed, {fail} failed")
    sys.exit(1 if fail else 0)


if __name__ == "__main__":
    main()
