#!/usr/bin/env python3
"""Browser tests for the access-management front end (free trial, beta, subscription screen).

Runs real Chromium against the real pages served from this repository. The Supabase Edge Functions are replaced by a small
in-test fake, so these tests prove what the BROWSER does with each server answer. They do not prove the server: that is covered by
supabase/functions/_shared/access.test.mjs. Run:  python3 tests/access/browser.py   (needs: pip install playwright; playwright install chromium)
"""
import base64, functools, http.server, json, os, re, socketserver, sys, threading, time, traceback
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PORT = 8791
BASE = f"http://127.0.0.1:{PORT}/critical-care-universe/"
SB = "https://ruuvtmdabnmutxxqgfkj.supabase.co"
UID = "11111111-1111-4111-8111-111111111111"


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


socketserver.TCPServer.allow_reuse_address = True
SRV = socketserver.ThreadingTCPServer(("127.0.0.1", PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=SRV.serve_forever, daemon=True).start()


def b64(o):
    return base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")


JWT = b64({"alg": "HS256", "typ": "JWT"}) + "." + b64({"sub": UID, "role": "authenticated", "exp": 4102444800}) + ".sig"
SESSION = {"access_token": JWT, "token_type": "bearer", "expires_in": 999999, "expires_at": 4102444800, "refresh_token": "r",
           "user": {"id": UID, "aud": "authenticated", "email": "doc@example.com", "email_confirmed_at": "2026-01-01T00:00:00Z", "confirmed_at": "2026-01-01T00:00:00Z",
                    "user_metadata": {"full_name": "Dr Test"}, "app_metadata": {}, "created_at": "2026-01-01T00:00:00Z"}}
PLAN = {"id": "CCU_MONTHLY", "pricePaise": 58000, "currency": "INR", "periodDays": 30}
RZP_STUB = """window.Razorpay=function(o){this.o=o;this.h={}};window.Razorpay.prototype.on=function(e,f){this.h[e]=f};
window.Razorpay.prototype.open=function(){window.__rzpOpts=this.o;var o=this.o;setTimeout(function(){var r={razorpay_payment_id:'pay_TEST123456',razorpay_signature:'a'.repeat(64)};
if(o.order_id)r.razorpay_order_id=o.order_id;if(o.subscription_id)r.razorpay_subscription_id=o.subscription_id;o.handler(r)},50)};"""


class Fake:
    """What the server would say. Tests change these fields; every request is recorded in .calls as (function, body)."""

    def __init__(self, access="trial", started=False, running=False, remaining=900, reason=None):
        self.access, self.started, self.running, self.remaining, self.reason = access, started, running, remaining, reason
        self.calls, self.config = [], {"beta_shutdown_message": None, "beta_shutdown_effective_at": "2026-12-31T00:00:00Z", "beta_end_date": None}
        self.closing = None
        self.verify_makes_paid = False
        self.supersede = False
        self.since = time.time()
        self.down = False
        self.asset_missing = False
        self.sub = None

    def left(self):
        """Seconds left, counted down like the server does while the trial is running."""
        return max(0, self.remaining - ((time.time() - self.since) if self.running else 0))

    def view(self):
        a = self.access
        rem = self.left()
        trial = {"status": "running" if self.running else ("paused" if self.started else "not_started"), "started": self.started, "secondsUsed": 900 - rem,
                 "remainingSeconds": rem, "limitSeconds": 900, "running": self.running, "eligible": a == "trial"}
        return {"ok": True, "access": a, "reason": self.reason or {"trial": "free_trial", "paid": "subscription", "beta": "beta", "none": "trial_expired"}[a],
                "subscriptionRequired": a == "none", "paid": {"active": True, "expiresAt": "2027-01-05T00:00:00Z", "platform": "web"} if a == "paid" else None,
                "beta": {"entitled": a == "beta", "approved": a == "beta", "closing": self.closing}, "trial": trial, "plan": PLAN, "serverTime": "2026-12-06T00:00:00Z", **({"subscription": self.sub} if self.sub else {})}

    def names(self):
        return [c[0] for c in self.calls]

    def count(self, n):
        return self.names().count(n)

    def handle(self, route, req):
        if os.environ.get("TDEBUG"):
            print("REQ", req.method, req.url[-30:])
        cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST, OPTIONS, GET"}
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors)
        j = {**cors, "Content-Type": "application/json"}
        u = req.url
        if "/rest/v1/ccu_config" in u:
            return route.fulfill(status=200, headers=j, body=json.dumps(self.config))
        if "/functions/v1/" not in u:
            return route.fulfill(status=200, headers=j, body="{}")
        name = u.split("/functions/v1/")[1].split("?")[0]
        try:
            body = json.loads(req.post_data or "{}")
        except Exception:
            body = {}
        if self.down:
            return route.abort()
        self.calls.append((name, body))
        if name == "admin-access":
            return route.fulfill(status=404, headers=j, body=json.dumps({"error": "NOT_FOUND"}))
        if name == "admin-beta":
            if body.get("action") == "list":
                return route.fulfill(status=200, headers=j, body=json.dumps({"me": "owner@example.com", "users": [{"user_id": "22222222-2222-4222-8222-222222222222", "email": "dr@example.com", "access_status": "pending", "created_at": "2026-12-01T00:00:00Z"}]}))
            return route.fulfill(status=200, headers=j, body=json.dumps({"user": {"user_id": body.get("user_id"), "email": "dr@example.com", "access_status": body.get("status"), "created_at": "2026-12-01T00:00:00Z"}}))
        if name == "get-asset-url":
            if self.access == "none" or (self.access == "trial" and self.left() <= 0):
                return route.fulfill(status=402, headers=j, body=json.dumps({"error": "subscription_required"}))
            if self.access == "trial" and not self.running:
                return route.fulfill(status=403, headers=j, body=json.dumps({"error": "trial_not_running"}))
            if self.asset_missing:
                return route.fulfill(status=404, headers=j, body=json.dumps({"error": "not_found"}))
            return route.fulfill(status=200, headers=j, body=json.dumps({"ok": True, "expiresInSeconds": 300, "urls": {body["path"]: "https://signed.example/" + body["path"] + "?token=T"}}))
        if name == "start-trial":
            if self.access == "trial" and self.remaining > 0:
                if not self.running:
                    self.since = time.time()
                self.started = self.running = True
        elif name == "pause-trial":
            self.remaining, self.running = self.left(), False
        elif name == "heartbeat-trial" and self.supersede:
            return route.fulfill(status=409, headers=j, body=json.dumps({**self.view(), "ok": False, "error": "session_superseded"}))
        elif name == "heartbeat-trial" and not self.running and self.access == "trial":
            return route.fulfill(status=409, headers=j, body=json.dumps({**self.view(), "ok": False, "error": "not_running"}))
        elif name == "create-payment-order":
            m = body.get("mode")
            d = {"mode": m, "key_id": "rzp_test_stub", "amount": 58000, "currency": "INR", "name": "Critical Care Universe", "description": "x", "prefill_email": "doc@example.com"}
            d.update({"subscription_id": "sub_TEST123456"} if m == "auto_renew" else {"order_id": "order_TEST123456"})
            return route.fulfill(status=200, headers=j, body=json.dumps(d))
        elif name in ("verify-google-purchase", "verify-apple-transaction"):
            if self.verify_makes_paid:
                self.access = "paid"
            return route.fulfill(status=200 if self.verify_makes_paid else 409, headers=j, body=json.dumps({"ok": self.verify_makes_paid}))
        elif name == "verify-payment":
            if self.verify_makes_paid:
                self.access = "paid"
            return route.fulfill(status=200, headers=j, body=json.dumps({"ok": self.verify_makes_paid, "status": "captured" if self.verify_makes_paid else "amount_mismatch"}))
        return route.fulfill(status=200, headers=j, body=json.dumps(self.view()))


class Env:
    def __init__(self, pw, fake, session=True, mobile=True):
        self.fake = fake
        self.browser = pw.chromium.launch()
        self.ctx = self.browser.new_context(viewport={"width": 390, "height": 844} if mobile else {"width": 1280, "height": 800}, service_workers="block")
        if session:
            self.ctx.add_init_script("try{localStorage.setItem('ccu-beta-auth', %s)}catch(e){}" % json.dumps(json.dumps(SESSION)))
        if not os.environ.get("SLOWBEAT"): self.ctx.add_init_script("(function(){var si=window.setInterval;window.setInterval=function(f,t){return si.call(window,f,t===15000?1000:t)}})()")   # the 15 s heartbeat runs every second here
        self.ctx.route(SB + "/**", fake.handle)
        self.ctx.route("https://checkout.razorpay.com/**", lambda r, q: r.fulfill(status=200, headers={"Content-Type": "application/javascript"}, body=RZP_STUB))
        self.ctx.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!.*supabase\.co)(?!checkout\.razorpay\.com).*"), lambda r, q: r.abort())
        self.page = self.ctx.new_page()
        global PAGE
        PAGE = self.page
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)[:200]))

    def open(self, path):
        self.page.goto(BASE + path, wait_until="domcontentloaded")
        return self.page

    def wait(self, js, timeout=15000):
        self.page.wait_for_function(js, timeout=timeout)

    def close(self):
        self.browser.close()


RESULTS = []
PAGE = None


def sleep(sec):
    """Wait while the browser and the fake server keep running (a plain time.sleep would freeze Playwright's route handlers)."""
    PAGE.wait_for_timeout(int(sec * 1000))


def until(cond, timeout=8.0, what=""):
    """Poll: the page and the fake server run in different threads, so wait for a fact instead of sleeping and hoping."""
    t0 = time.time()
    while time.time() - t0 < timeout:
        if cond():
            return True
        sleep(0.1)
    raise AssertionError("timed out waiting for " + (what or "condition"))


def scenario(fn):
    RESULTS.append(fn)
    return fn


def pill_text(page):
    return page.evaluate("(document.querySelector('.ca-pill')||{}).textContent||''")


# ---------------------------------------------------------------- Home trigger
@scenario
def t01_trial_does_not_start_on_load_legal_logo_or_when_home_appears(pw):
    """Real page: gate -> notices -> logo -> Home. The trial must not start through any of it, only on a tap (spec: items 1 to 5)."""
    f = Fake(); e = Env(pw, f); p = e.open("index.html")
    e.wait("!!document.querySelector('.ca-pill')")
    assert f.count("get-entitlement") >= 1 and f.count("start-trial") == 0, f.names()
    for _ in range(60):                                       # the notices, the logo, then Home
        if p.evaluate("!!document.querySelector('[data-ccu-home]')"):
            break
        if p.get_by_role("button", name=re.compile("^Continue$")).count():
            p.get_by_role("button", name=re.compile("^Continue$")).first.click()
        sleep(1)
    assert p.evaluate("!!document.querySelector('[data-ccu-home]')"), "Home never appeared"
    sleep(2.5)
    assert f.count("start-trial") == 0, "Home appearing must not start the trial: " + str(f.names())
    p.locator("#brand").click(force=True)                     # the logo/brand header is not a button
    sleep(0.6)
    assert f.count("start-trial") == 0, "tapping the logo must not start the trial"
    p.locator("#bSet").click()                                # a real Home button
    e.wait("document.querySelector('.ca-pill') && !document.querySelector('.ca-pill').classList.contains('idle')", 8000)
    assert f.count("start-trial") == 1, f.names()
    assert f.calls[[c[0] for c in f.calls].index("start-trial")][1].get("session_id"), "a session id travels with the start"
    e.close()


def home(pw, fake):
    e = Env(pw, fake); p = e.open("home/index.html")
    e.wait("!!document.querySelector('#bHome')")
    e.wait("window.ccuAccess && window.ccuAccess.state().access")          # the server's verdict has been applied
    sleep(0.8)
    return e, p


@scenario
def t02_any_home_button_starts_it_including_settings_and_buttons_added_later(pw):
    for sel in ["#bHome", "#bGate", "#bSet", "#bQuick", "#bProfile"]:
        f = Fake(); e, p = home(pw, f)
        assert f.count("start-trial") == 0
        p.locator(sel).click(timeout=5000); sleep(0.8)
        assert f.count("start-trial") == 1, sel + " " + str(f.names())
        e.close()
    f = Fake(); e, p = home(pw, f)                          # a button that does not exist yet is covered by the same listener
    p.evaluate("()=>{const b=document.createElement('button');b.id='later';b.type='button';b.textContent='New';b.style.cssText='position:fixed;left:10px;top:200px;z-index:99999;width:80px;height:40px';document.querySelector('[data-ccu-home]').appendChild(b)}")
    p.locator("#later").click(); sleep(0.8)
    assert f.count("start-trial") == 1
    e.close()


@scenario
def t03_non_buttons_and_idle_time_do_not_start_it(pw):
    f = Fake(); e, p = home(pw, f)
    p.mouse.click(200, 400); p.locator("#brand").click(force=True); p.keyboard.press("Tab")
    sleep(3)
    assert f.count("start-trial") == 0, f.names()
    p.evaluate("document.querySelector('#bSet').click(); document.querySelector('#bGate').dispatchEvent(new MouseEvent('click',{bubbles:true}))")   # clicks made by scripts, not by a person
    sleep(1)
    assert f.count("start-trial") == 0, "a script's click is not a tap: " + str(f.names())
    e.close()


@scenario
def t04_second_tap_does_not_restart_or_double_count(pw):
    f = Fake(); e, p = home(pw, f)
    p.locator("#bSet").click(); sleep(0.5); p.locator("#bGate").click(); sleep(0.5); p.locator("#bHome").click(); sleep(1)
    assert f.count("start-trial") == 1, f.names()
    e.close()


@scenario
def t05_beta_and_paid_never_start_or_show_the_trial(pw):
    for acc in ["beta", "paid"]:
        f = Fake(access=acc); e, p = home(pw, f)
        p.locator("#bSet").click(); sleep(1.2)
        assert f.count("start-trial") == 0 and f.count("heartbeat-trial") == 0 and f.count("pause-trial") == 0, (acc, f.names())
        assert not p.evaluate("!!document.querySelector('.ca-pill')"), acc + " must not show the FREE TRIAL pill"
        e.close()


# ---------------------------------------------------------------- clock, background, resume
@scenario
def t06_pill_shows_free_trial_and_mm_ss(pw):
    f = Fake(started=True, running=True, remaining=754); e, p = home(pw, f)
    t = pill_text(p)
    assert "FREE TRIAL" in t and re.search(r"12:\d\d", t), t
    e.close()


@scenario
def t07_background_pauses_and_foreground_resumes(pw):
    f = Fake(started=True, running=True, remaining=600); e, p = home(pw, f)
    n0 = f.count("pause-trial")
    p.evaluate("()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'))}")
    until(lambda: f.count("pause-trial") == n0 + 1, what="pause on background " + str(f.names()))
    s0 = f.count("start-trial")
    p.evaluate("()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'))}")
    until(lambda: f.count("start-trial") == s0 + 1, what="resume on foreground " + str(f.names()))
    e.close()


@scenario
def t08_trial_that_was_started_earlier_resumes_on_next_open(pw):
    f = Fake(started=True, running=False, remaining=420); e, p = home(pw, f); sleep(1)
    assert f.count("start-trial") == 1, f.names()
    e.close()


@scenario
def t09_five_minute_and_one_minute_reminders(pw):
    f = Fake(started=True, running=True, remaining=302); e, p = home(pw, f); sleep(3.2)
    assert "5 minutes" in p.evaluate("(document.querySelector('.ca-toast')||{}).textContent||''"), "five-minute reminder"
    e.close()
    f = Fake(started=True, running=True, remaining=62); e, p = home(pw, f); sleep(3.2)
    t = p.evaluate("(document.querySelector('.ca-toast')||{}).textContent||''")
    assert "1 minute" in t and "Subscribe" in t, t
    assert p.evaluate("document.querySelector('.ca-toast').classList.contains('crit')"), "the one-minute reminder is prominent"
    e.close()


@scenario
def t10_at_zero_the_server_is_asked_and_the_subscribe_screen_appears(pw):
    f = Fake(started=True, running=True, remaining=2); e, p = home(pw, f)
    def beat(route_name="heartbeat-trial"):
        f.access, f.running, f.remaining = "none", False, 0
    orig = f.view
    sleep(0.2); beat()                                  # the server now says the trial is over
    e.wait("!!document.querySelector('.ca-wall')", 8000)
    t = p.evaluate("document.querySelector('.ca-wall').innerText")
    assert "free trial has ended" in t.lower() and "580" in t and "Sign out" in t, t
    e.close()


# ---------------------------------------------------------------- subscribe screen
def wall_env(pw, **kw):
    f = Fake(access="none", **kw); e, p = home(pw, f) if False else (None, None)
    e = Env(pw, f); p = e.open("home/index.html"); e.wait("!!document.querySelector('.ca-wall')"); return f, e, p


@scenario
def t11_subscribe_screen_has_one_plan_one_price_and_a_sign_out(pw):
    f, e, p = wall_env(pw)
    t = p.evaluate("document.querySelector('.ca-wall').innerText")
    assert t.count("CCU Monthly") == 1 and "₹580" in t, t
    for bad in ["6 month", "12 month", "6-month", "12-month", "annual", "yearly", "six month"]:
        assert bad not in t.lower(), bad
    assert p.evaluate("!!document.querySelector('.ca-wall #caOut')"), "Sign Out button"
    assert p.evaluate("document.querySelector('input[value=one_time]').checked") and not p.evaluate("document.querySelector('input[value=auto_renew]').checked"), "auto-renew is off by default"
    assert p.evaluate("document.querySelector('#caConsentRow').hidden"), "the auto-renew authorisation only appears once auto-renew is chosen"
    e.close()


POLICY = ("Your subscription provides premium access for one month from successful activation. Auto-renewal is optional and requires your explicit consent. "
          "If you disable auto-renewal, your existing access continues until the current subscription expires. You can manually purchase another month at any time. "
          "Subscription payments are non-refundable except where a refund or reversal is required by applicable law, payment-provider rules or app-store policies.")


@scenario
def t11b_subscribe_screen_shows_the_policy_and_no_refund_promise(pw):
    f, e, p = wall_env(pw)
    t = p.evaluate("document.querySelector('.ca-wall').innerText")
    assert " ".join(t.split()).find(POLICY) >= 0, t
    assert "CCU Monthly Subscription" in t and "₹580" in t, t
    for bad in ["cancel any time", "cancel anytime", "money back", "full refund", "partial refund", "request a refund", "get a refund"]:
        assert bad not in t.lower(), bad
    e.close()


def account_text(pw, **kw):
    f = Fake(access="paid", **kw); e = Env(pw, f); p = e.open("home/index.html"); sleep(1.0)
    p.evaluate("window.ccuAccess.openAccount()"); e.wait("!!document.querySelector('.ca-wall #caPolicy')")
    return f, e, p, " ".join(p.evaluate("document.querySelector('.ca-wall').innerText").split())


@scenario
def t11c_account_panel_shows_paid_through_auto_renew_status_and_policy_only(pw):
    f, e, p, t = account_text(pw, )
    assert "CCU Monthly Subscription" in t and "₹580/month" in t, t
    assert "Paid through" in t and "Auto-renewal Off" in t, t
    assert POLICY in t, t
    assert "Buy another month" in t, "manual renewal is always available on the website"
    assert "turn off automatic renewal" not in t.lower(), "nothing to turn off when it is off"
    for bad in ["refund this", "request a refund", "cancel and refund", "money back"]:
        assert bad not in t.lower(), bad
    assert p.evaluate("!document.querySelector('.ca-wall [data-refund], .ca-wall #caRefund')")
    e.close()


@scenario
def t11d_turning_auto_renew_off_keeps_the_paid_through_date_on_screen(pw):
    f = Fake(access="paid"); f.sub = {"platform": "web", "status": "active", "expiry": "2027-01-05T00:00:00Z", "autoRenew": True, "mandate": "active"}
    e = Env(pw, f); p = e.open("home/index.html"); sleep(1.0)
    p.evaluate("window.ccuAccess.openAccount()"); e.wait("!!document.querySelector('.ca-wall #caCancel')")
    t = " ".join(p.evaluate("document.querySelector('.ca-wall').innerText").split())
    assert "Auto-renewal On" in t and "Paid through" in t and "Turn off automatic renewal" in t, t
    p.on("dialog", lambda d: d.accept())
    p.locator("#caCancel").click(); e.wait("document.querySelector('.ca-wall .ca-msg.ok') && !document.querySelector('.ca-wall .ca-msg.ok').hidden")
    assert f.count("cancel-auto-renew") == 1
    assert "Access continues until" in p.evaluate("document.querySelector('.ca-wall .ca-msg.ok').innerText")
    e.close()


@scenario
def t11e_expired_user_sees_last_paid_date_and_can_buy_another_month(pw):
    f = Fake(access="none"); f.sub = {"platform": "web", "status": "expired", "expiry": "2026-11-20T00:00:00Z", "autoRenew": False, "mandate": "none"}
    e = Env(pw, f); p = e.open("home/index.html"); e.wait("!!document.querySelector('.ca-wall')")
    p.evaluate("window.ccuAccess.openAccount()"); e.wait("!!document.querySelector('.ca-wall #caPolicy')")
    t = " ".join(p.evaluate("document.querySelector('.ca-wall').innerText").split())
    assert "Last paid through" in t and "Auto-renewal Off" in t and "Subscribe" in t, t
    e.close()


@scenario
def t12_terms_and_auto_renew_consent_are_required_before_any_payment_starts(pw):
    f, e, p = wall_env(pw)
    p.locator("#caPay").click(); sleep(0.5)
    assert f.count("create-payment-order") == 0 and "terms" in p.inner_text("#caMsg").lower()
    p.locator("#caTerms").check(); p.locator("input[value=auto_renew]").check()
    p.locator("#caPay").click(); sleep(0.5)
    assert f.count("create-payment-order") == 0 and "authorise" in p.inner_text("#caMsg").lower(), "auto-renew needs its own explicit tick"
    e.close()


@scenario
def t13_one_time_payment_is_not_trusted_until_the_server_confirms(pw):
    f, e, p = wall_env(pw)
    p.locator("#caTerms").check(); p.locator("#caPay").click()
    until(lambda: f.count("verify-payment") >= 1, 10, "verify-payment " + str(f.names())); sleep(0.6)
    c = [c for c in f.calls if c[0] == "create-payment-order"]
    assert len(c) == 1 and c[0][1]["mode"] == "one_time" and c[0][1]["auto_renew_consent"] is False and "amount" not in c[0][1] and "price" not in c[0][1], c
    assert f.count("verify-payment") == 1
    vb = [x for x in f.calls if x[0] == "verify-payment"][0][1]
    assert vb["kind"] == "order" and vb["razorpay_order_id"] == "order_TEST123456"
    assert p.evaluate("!!document.querySelector('.ca-wall')"), "the checkout's success callback alone must NOT unlock the app"
    e.close()


@scenario
def t14_access_opens_only_when_the_server_reports_paid(pw):
    f, e, p = wall_env(pw); f.verify_makes_paid = True
    p.locator("#caTerms").check(); p.locator("#caPay").click()
    e.wait("!document.querySelector('.ca-wall')", 10000)
    assert f.count("verify-payment") == 1
    e.close()


@scenario
def t15_auto_renew_sends_explicit_consent(pw):
    f, e, p = wall_env(pw)
    p.locator("#caTerms").check(); p.locator("input[value=auto_renew]").check(); p.locator("#caConsent").check(); p.locator("#caPay").click()
    until(lambda: f.count("verify-payment") >= 1, 10, "verify-payment " + str(f.names()))
    c = [c for c in f.calls if c[0] == "create-payment-order"][0][1]
    assert c["mode"] == "auto_renew" and c["auto_renew_consent"] is True and c["accept_terms"] is True, c
    assert [x for x in f.calls if x[0] == "verify-payment"][0][1]["kind"] == "subscription"
    e.close()


@scenario
def t16_beta_closed_shows_the_announcement(pw):
    f = Fake(access="none", reason="beta_ended"); e = Env(pw, f); p = e.open("home/index.html"); e.wait("!!document.querySelector('.ca-wall')")
    e.wait("document.querySelector('#caLead') && /beta programme/i.test(document.querySelector('#caLead').textContent)", 6000)
    t = p.inner_text("#caLead")
    assert "Thank you for being part of the Critical Care Universe beta programme" in t and "active subscription" in t and "[date]" not in t, t
    assert "Beta access has concluded" in p.evaluate("document.querySelector('.ca-wall h1').textContent")
    e.close()


@scenario
def t17_beta_doctor_sees_a_scheduled_closure_notice(pw):
    f = Fake(access="beta"); f.closing = {"at": "2027-01-31T00:00:00Z", "message": "Beta access will conclude on 2027-01-31. Continued access after this date will require an active subscription."}
    e, p = home(pw, f); sleep(0.8)
    assert "conclude" in p.evaluate("(document.querySelector('.ca-toast')||{}).textContent||''")
    e.close()


# ---------------------------------------------------------------- app pages (guard)
@scenario
def t18_guarded_app_page_without_a_session_goes_to_sign_in(pw):
    f = Fake(); e = Env(pw, f, session=False); p = e.open("universe/nexus.html")
    e.wait("location.pathname.endsWith('/critical-care-universe/') || location.pathname.endsWith('/index.html')", 12000)
    e.close()


@scenario
def t19_guarded_page_blocks_when_access_ended_and_resumes_only_a_trial_already_started(pw):
    f = Fake(access="none"); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!document.querySelector('.ca-wall')", 12000)
    assert f.count("start-trial") == 0
    e.close()
    f = Fake(started=True, running=False, remaining=600); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!document.querySelector('.ca-pill')", 12000); sleep(1)
    assert f.count("start-trial") == 1, "a trial that was started earlier counts again while the page is in use: " + str(f.names())
    e.close()


def at_root(e):
    e.wait("location.pathname.endsWith('/critical-care-universe/') || location.pathname.endsWith('/index.html')", 15000)


# ---------------------------------------------------------------- the trial starts ONLY from Home (PR #59 correction)
@scenario
def t22_direct_simulator_url_never_starts_the_trial(pw):
    """Spec 5: a simulator opened by URL with an unstarted trial is sent to Home; nothing is started or used."""
    for path in ["universe/nexus.html", "universe/living-command.html", "universe/pathodynamics/index.html", "universe/memory-lab/index.html", "universe/avatar-creator.html"]:
        f = Fake(); e = Env(pw, f); e.open(path); at_root(e); sleep(1.5)
        assert f.count("start-trial") == 0, path + " " + str(f.names())
        assert f.count("heartbeat-trial") == 0, path + " no time may be counted"
        e.close()


@scenario
def t23_direct_shell_tab_never_starts_the_trial(pw):
    """Spec 6: the six-tab shell restored on a tab other than Home: no trial, no free use; Go to Home then a tap starts it."""
    f = Fake(); e = Env(pw, f); e.ctx.add_init_script("try{localStorage.setItem('ccu.shell.avatar','{\"id\":\"wave\"}')}catch(e){}"); p = e.open("shell/index.html?nav=v2"); sleep(3)
    assert f.count("start-trial") == 0, "the shell's Home appearing starts nothing: " + str(f.names())
    p.evaluate("history.replaceState({ccuShell:{tab:'hub',view:'landing',group:null,item:null},ccuDepth:0},'')"); p.reload(wait_until="domcontentloaded")
    e.wait("document.documentElement.textContent.indexOf('Go to Home')>=0", 15000); sleep(1.5)
    assert f.count("start-trial") == 0, "a restored non-Home tab must not start the trial: " + str(f.names())
    assert p.evaluate("!!document.querySelector('.ca-pill')") is False
    p.get_by_role("button", name="Go to Home").click(); sleep(4)
    assert f.count("start-trial") == 0, "going to Home is not a Home tap: " + str(f.names())
    p.add_style_tag(content="canvas{pointer-events:none!important}"); p.locator(".home-enter").first.click(force=True); sleep(1)         # a real Home button
    assert f.count("start-trial") == 1, f.names()
    e.close()


@scenario
def t24_every_home_button_category_starts_it_in_the_startup_home(pw):
    kinds = {"nav button": "#bSet", "profile button": "#bProfile", "tile (role=button)": ".tile[role=button]", "guideline link": "a.fv"}   # (quick-tool links only appear after the Quick button, itself a Home tap)
    for name, sel in kinds.items():
        f = Fake(); e, p = home(pw, f)
        p.evaluate("document.addEventListener('click',function(ev){if(ev.target.closest('a'))ev.preventDefault()})")      # stay on the page; the trigger sees the click first
        p.add_style_tag(content="canvas,#heroFrame{pointer-events:none!important;display:none!important}")                                                  # the hero picture sits over some links: tap the link itself
        assert f.count("start-trial") == 0
        p.locator(sel).first.click(force=True, timeout=5000); sleep(0.9)
        assert f.count("start-trial") == 1, name + " " + str(f.names())
        e.close()


@scenario
def t25_every_home_button_category_starts_it_in_the_six_tab_shell(pw):
    kinds = {"enter button": ".home-enter", "list item": ".hl-item", "quick action": ".hc-qa-b"}
    for name, sel in kinds.items():
        f = Fake(); e = Env(pw, f); e.ctx.add_init_script("try{localStorage.setItem('ccu.shell.avatar','{\"id\":\"wave\"}')}catch(e){}")
        p = e.open("shell/index.html?nav=v2"); e.wait("!!document.querySelector('" + sel.split()[-1] + "')", 20000); sleep(2.5)
        assert f.count("start-trial") == 0, name + " before any tap: " + str(f.names())
        p.evaluate("document.addEventListener('click',function(ev){if(ev.target.closest('a'))ev.preventDefault()})")
        p.add_style_tag(content="canvas{pointer-events:none!important}")
        p.locator(sel).first.click(force=True, timeout=5000); sleep(1)
        assert f.count("start-trial") == 1, name + " " + str(f.names())
        e.close()


@scenario
def t26_tap_on_home_then_module_page_opens_and_counts_without_a_second_start(pw):
    """The Home tap records the start; the module opened next sees a started trial and just counts."""
    f = Fake(); e, p = home(pw, f)
    p.locator("#bSet").click(); sleep(0.8)
    assert f.count("start-trial") == 1
    p.goto(BASE + "universe/nexus.html", wait_until="domcontentloaded"); e.wait("!!document.querySelector('.ca-pill')", 12000); sleep(1.5)
    assert f.count("start-trial") == 1, "no second start: " + str(f.names())
    assert "FREE TRIAL" in pill_text(p)
    e.close()


@scenario
def t41_simulator_pages_outside_the_shell_keep_the_trial_clock_running(pw):
    """From Home into a simulator that sits in the top folder (OSCE World, a premium page): the clock keeps counting there, with no second start.
    Before the access check was added to those pages the clock stopped as soon as the person left Home."""
    f = Fake(); e, p = home(pw, f)
    p.locator("#bSet").click(); sleep(0.8)
    assert f.count("start-trial") == 1
    p.goto(BASE + "../osce.html", wait_until="domcontentloaded"); e.wait("!!document.querySelector('.ca-pill')", 12000); sleep(1.5)
    assert f.count("start-trial") == 1, "no second start: " + str(f.names())
    assert "FREE TRIAL" in pill_text(p)
    b = f.count("heartbeat-trial"); sleep(2.5)
    assert p.evaluate("window.ccuAccess.state().running") is True, "the clock is running on the simulator page"
    e.close()


@scenario
def t43_icu_door_and_mcqs_button_on_home_keep_the_clock_running_and_mcqs_opens_the_mcq_tab(pw):
    """Home -> the ICU door and Home -> Quick -> MCQs both land on the Human Atlas page at the site root. That page carries the access check now,
    so the clock keeps counting there; and the MCQs button opens the question bank, not the front of the Atlas."""
    f = Fake(); e, p = home(pw, f)
    p.locator("#bQuick").click()
    e.wait("[...document.querySelectorAll('a.qt')].every(function(a){return a.style.pointerEvents==='auto'&&a.style.opacity==='1'})", 20000)      # the tiles have flowed in
    assert f.count("start-trial") == 1, f.names()
    p.locator("a.qt", has_text="MCQs").first.click(force=True)
    until(lambda: "tab=test" in p.url, 20, "the MCQs button to open the question bank page")
    e.wait("!!document.querySelector('.ca-pill')", 15000); sleep(1.5)
    assert "FREE TRIAL" in pill_text(p), pill_text(p)
    assert f.count("start-trial") == 1, "no second start: " + str(f.names())
    e.wait("document.querySelectorAll('[data-mcq-system]').length>1", 20000)          # the question bank's list of systems is on screen
    assert p.evaluate("window.ccuAccess.state().running") is True
    e.close()
    f = Fake(); e, p = home(pw, f)
    p.locator("#bSet").click(); sleep(0.8)
    p.goto(BASE + "../index.html?open=1", wait_until="domcontentloaded"); e.wait("!!document.querySelector('.ca-pill')", 15000); sleep(1.5)
    assert f.count("start-trial") == 1, "no second start: " + str(f.names())
    assert "FREE TRIAL" in pill_text(p) and p.evaluate("window.ccuAccess.state().running") is True
    e.close()


@scenario
def t42_sweep_every_app_page_counts_after_a_home_tap(pw):
    """SLOW sweep (set CCU_SWEEP=1): start the trial on Home, then open EVERY app page in turn. On each, the clock must be running, with no second start.
    Skipped unless CCU_SWEEP is set."""
    if not os.environ.get("CCU_SWEEP"):
        return
    import subprocess
    skip = {"404.html", "index.html", "critical-care-universe/index.html", "critical-care-universe/admin/index.html"}
    pages = [f for f in subprocess.check_output(["git", "ls-files", "-z", "*.html"], cwd=ROOT, text=True).split("\0") if f
             and not f.startswith(("tests/", "supabase/", ".github/", "critical-care-universe/legal/")) and f not in skip]
    f = Fake(); e, p = home(pw, f)
    p.locator("#bSet").click(); sleep(0.8)
    assert f.count("start-trial") == 1
    bad = []
    from urllib.parse import quote
    for path in pages:
        try:
            p.goto(BASE + "../" + quote(path), wait_until="domcontentloaded", timeout=30000)
            e.wait("!!document.querySelector('.ca-pill') && window.ccuAccess && window.ccuAccess.state().running === true", 15000)
        except Exception as ex:
            bad.append((path, "not counting: " + str(ex)[:80])); continue
        if f.count("start-trial") != 1:
            bad.append((path, "a second start was made"))
    print("  swept", len(pages), "pages;", len(bad), "problems")
    assert not bad, bad[:10]
    assert f.left() < 900, "the balance went down while moving between pages, and was never reset: " + str(f.left())
    e.close()


@scenario
def t27_refresh_keeps_the_balance_and_never_resets_it(pw):
    f = Fake(); e, p = home(pw, f)
    p.locator("#bSet").click(); sleep(4)
    left1 = f.left()
    p.reload(wait_until="domcontentloaded"); e.wait("window.ccuAccess && window.ccuAccess.state().access", 15000); sleep(1.5)
    shown = p.evaluate("window.ccuAccess.state().remaining")
    assert shown <= left1 + 1 and shown < 900, (shown, left1)
    assert f.left() < 900 and f.started
    e.close()


@scenario
def t28_beta_subscriber_and_expired_users_are_never_started_by_home_taps(pw):
    for acc in ["beta", "paid"]:
        f = Fake(access=acc); e, p = home(pw, f); p.locator("#bSet").click(); sleep(1)
        assert f.count("start-trial") == 0 and f.count("heartbeat-trial") == 0, acc + " " + str(f.names())
        assert p.evaluate("!document.querySelector('.ca-pill')"), acc + " has no trial pill"
        e.close()
    f = Fake(access="none"); e = Env(pw, f); e.open("home/index.html"); e.wait("!!document.querySelector('.ca-wall')", 12000)
    assert f.count("start-trial") == 0, "an expired account is sent to the subscription screen, not a trial"
    e.close()


@scenario
def t20_signing_out_stops_the_clock_first(pw):
    f = Fake(started=True, running=True, remaining=500); e, p = home(pw, f)
    n = f.count("pause-trial")
    p.evaluate("window.ccuAccess.pause()"); sleep(0.8)
    assert f.count("pause-trial") == n + 1
    e.close()


@scenario
def t21_a_second_tab_taking_over_stops_this_one(pw):
    f = Fake(started=True, running=True, remaining=500); e, p = home(pw, f)
    f.supersede = True                                       # the server reports that another tab or device now owns the running trial
    e.wait("!!document.querySelector('.ca-wall')", 25000)
    assert "elsewhere" in p.evaluate("document.querySelector('.ca-wall h1').textContent")
    assert p.evaluate("window.ccuAccess.state().running") is False, "this tab stops counting"
    e.close()


VIDEO = "critical-care-universe/universe/videos/9ae30927.mp4"
PUB = "http://127.0.0.1/pub.mp4"


def asset(p, path=VIDEO):
    return p.evaluate("(a)=>window.ccuAssets.url(a[0],a[1]).then(u=>({ok:true,u}),e=>({ok:false,code:e.code||e.message}))", [path, PUB])


# ---------------------------------------------------------------- protected files (get-asset-url) and connection loss
@scenario
def t29_protected_file_gets_a_signed_link_and_unlisted_files_stay_public(pw):
    f = Fake(access="paid"); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!window.ccuAssets && window.ccuAccess.state().access", 12000)
    r = asset(p); assert r["ok"] and r["u"].startswith("https://signed.example/" + VIDEO), r
    assert f.count("get-asset-url") == 1
    asset(p); assert f.count("get-asset-url") == 1, "a link is reused for a few minutes, not requested on every play"
    r = asset(p, "critical-care-universe/universe/not-listed.mp4"); assert r["u"] == PUB and f.count("get-asset-url") == 1, "a file that is not listed is served from its public address"
    e.close()


@scenario
def t30_beta_gets_links_and_trial_only_while_running(pw):
    f = Fake(access="beta"); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!window.ccuAssets && window.ccuAccess.state().access", 12000)
    assert asset(p)["ok"]; e.close()
    f = Fake(started=True, running=True, remaining=500); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!document.querySelector('.ca-pill')", 12000)
    assert asset(p)["ok"], "a running trial may fetch"
    f.running = False                                          # the server no longer sees the trial as running
    r = asset(p, VIDEO.replace("9ae30927", "7e543d52")); assert not r["ok"] and r["code"] == "trial_not_running", r
    e.close()


@scenario
def t31_expired_or_unsubscribed_account_gets_no_link_and_sees_the_subscribe_screen(pw):
    f = Fake(access="none"); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!window.ccuAssets && !!document.querySelector('.ca-wall')", 12000)
    r = asset(p); assert not r["ok"] and r["code"] == "subscription_required", r
    assert "signed.example" not in str(r)
    e.close()


@scenario
def t32_file_not_uploaded_yet_falls_back_to_the_public_copy(pw):
    f = Fake(access="paid"); f.asset_missing = True; e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!window.ccuAssets && window.ccuAccess.state().access", 12000)
    r = asset(p); assert r["ok"] and r["u"] == PUB, r
    e.close()


@scenario
def t33_losing_the_connection_locks_the_trial_and_it_resumes_when_the_server_answers(pw):
    f = Fake(started=True, running=True, remaining=500); e = Env(pw, f)
    e.ctx.add_init_script("window.CCU_OFFLINE_MS=4000")
    p = e.open("universe/nexus.html"); e.wait("!!document.querySelector('.ca-pill')", 12000); sleep(1.5)
    f.down = True                                              # the server cannot be reached
    e.wait("!!document.querySelector('.ca-wall') && document.querySelector('.ca-wall').textContent.indexOf('Connection lost')>=0", 20000)
    assert p.evaluate("window.ccuAccess.state().running") is False, "the local clock stops while locked"
    f.down = False
    e.wait("!document.querySelector('.ca-wall')", 20000)
    e.wait("window.ccuAccess.state().running === true", 10000)
    e.close()


@scenario
def t34_displayed_timer_follows_the_server_balance(pw):
    f = Fake(started=True, running=True, remaining=800); e = Env(pw, f); p = e.open("universe/nexus.html"); e.wait("!!document.querySelector('.ca-pill')", 12000)
    f.remaining, f.since = 300, time.time()                    # the server's balance is lower than this page believes
    until(lambda: 295 <= p.evaluate("window.ccuAccess.state().remaining") <= 301, timeout=12, what="pill follows the server")
    e.close()


# ---------------------------------------------------------------- native store billing: only the page's handling is tested here.
# The "plugin" below is a TEST DOUBLE written for these tests. It is never shipped and proves nothing about Google Play or the App Store.
DOUBLE = """window.Capacitor={getPlatform:function(){return '%s'},isNativePlatform:function(){return true}};
window.__bill=[];window.CCU_NATIVE_BILLING={purchase:function(a){window.__bill.push(['purchase',a]);return Promise.resolve(window.__res)},restore:function(a){window.__bill.push(['restore',a]);return Promise.resolve(window.__res)}};"""


def native_env(pw, platform, result, paid=False):
    f = Fake(access="none"); f.verify_makes_paid = paid
    e = Env(pw, f); e.ctx.add_init_script(DOUBLE % platform + "window.__res=" + json.dumps(result) + ";")
    p = e.open("home/index.html"); e.wait("!!document.querySelector('#caBuy')", 15000)
    return f, e, p


@scenario
def t35_native_store_purchase_is_bound_to_the_account_and_unlocks_only_when_the_server_says_paid(pw):
    f, e, p = native_env(pw, "android", {"status": "purchased", "purchaseToken": "tok_" + "x" * 30}, paid=False)
    assert p.evaluate("!document.querySelector('.ca-opt')"), "no website payment options inside the store app"
    p.locator("#caBuy").click(); sleep(1.5)
    bill = p.evaluate("window.__bill"); assert bill[0][0] == "purchase" and bill[0][1]["accountId"] == UID and bill[0][1]["productId"] == "ccu_monthly", bill
    assert f.count("verify-google-purchase") == 1 and f.calls[[c[0] for c in f.calls].index("verify-google-purchase")][1] == {"purchase_token": "tok_" + "x" * 30}
    assert p.evaluate("!!document.querySelector('.ca-wall')"), "the store said purchased but the server did not confirm: still locked"
    e.close()
    f, e, p = native_env(pw, "android", {"status": "purchased", "purchaseToken": "tok_" + "x" * 30}, paid=True)
    p.locator("#caBuy").click(); e.wait("!document.querySelector('.ca-wall')", 10000)
    e.close()


@scenario
def t36_native_store_cancel_pending_and_empty_results_never_grant_or_call_the_server(pw):
    for res, word in [({"status": "cancelled"}, "Cancelled"), ({"status": "pending"}, "pending"), ({"status": "purchased"}, "did not return"), (None, "Cancelled")]:
        f, e, p = native_env(pw, "android", res, paid=True); p.locator("#caBuy").click(); sleep(1.2)
        assert word in p.evaluate("document.querySelector('.ca-wall').textContent"), (res, p.evaluate("document.querySelector('.ca-wall').textContent")[-200:])
        assert f.count("verify-google-purchase") == 0 and p.evaluate("!!document.querySelector('.ca-wall')"), res
        e.close()


@scenario
def t37_ios_restore_sends_the_transaction_id_to_the_server(pw):
    f, e, p = native_env(pw, "ios", {"status": "restored", "transactionId": "2000000123456789"}, paid=True)
    p.locator("#caRestore").click(); e.wait("!document.querySelector('.ca-wall')", 10000)
    assert f.calls[[c[0] for c in f.calls].index("verify-apple-transaction")][1] == {"transaction_id": "2000000123456789"}
    assert p.evaluate("window.__bill")[0][0] == "restore"
    e.close()


@scenario
def t38_store_app_without_a_billing_plugin_says_so_and_offers_no_fake_purchase(pw):
    f = Fake(access="none"); e = Env(pw, f); e.ctx.add_init_script("window.Capacitor={getPlatform:function(){return 'android'},isNativePlatform:function(){return true}}")
    p = e.open("home/index.html"); e.wait("!!document.querySelector('.ca-wall')", 15000); sleep(1)
    t = p.evaluate("document.querySelector('.ca-wall').textContent"); assert "not available in this build" in t and p.evaluate("!document.querySelector('#caBuy')")
    e.close()


@scenario
def t39_admin_page_still_approves_doctors_through_admin_beta_until_admin_access_is_deployed(pw):
    f = Fake(); e = Env(pw, f); p = e.open("admin/index.html")
    e.wait("!!document.querySelector('#list .u') && !document.querySelector('#legacyNote').hidden", 15000)
    assert f.count("admin-access") >= 1 and f.count("admin-beta") >= 1, f.names()
    p.locator("#list .u button[data-s=approved]").first.click(); sleep(1)
    last = [c for c in f.calls if c[0] == "admin-beta"][-1][1]; assert last == {"action": "set", "user_id": "22222222-2222-4222-8222-222222222222", "status": "approved"}, last
    e.close()


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    ok = fail = 0
    with sync_playwright() as pw:
        for fn in RESULTS:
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
