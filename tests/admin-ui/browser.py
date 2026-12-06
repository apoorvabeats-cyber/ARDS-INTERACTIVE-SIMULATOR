#!/usr/bin/env python3
"""Browser tests for the ADMIN page (critical-care-universe/admin/index.html).

What runs: real Chromium, the real admin page, and the REAL admin-access Edge Function (bundled from supabase/functions/admin-access/index.ts) over a REAL PostgreSQL that
carries the real migration. The payment provider is a FAKE (tests/db/support.mjs fakeRazorpay): no network call to Razorpay, Google, Apple or Supabase is ever made.
What this proves: what the page shows and sends, and what the function and database do with it. What it does NOT prove: the real Razorpay/Supabase behaviour (error shapes, auth).

Run (PostgreSQL will not start as root, so the host runs as a normal user; set CCU_HOST_USER to that user when you are root):
    python3 tests/admin-ui/browser.py [name-filter]       (needs: pip install playwright; playwright install chromium; cd tests/db && npm ci; cd tests/admin-ui && npm ci)
"""
import base64, functools, http.server, json, os, re, socketserver, subprocess, sys, threading, time, traceback, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PORT, HOSTPORT = 8791, 8793
BASE = f"http://127.0.0.1:{PORT}/critical-care-universe/"
HOST = f"http://127.0.0.1:{HOSTPORT}"
SB = "https://ruuvtmdabnmutxxqgfkj.supabase.co"
REASON = "Checked against the Razorpay dashboard today"


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


socketserver.TCPServer.allow_reuse_address = True
SRV = socketserver.ThreadingTCPServer(("127.0.0.1", PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=SRV.serve_forever, daemon=True).start()


def b64(o):
    return base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")


def session(role):
    jwt = b64({"alg": "HS256", "typ": "JWT"}) + "." + b64({"sub": role, "role": "authenticated", "exp": 4102444800}) + "." + role      # the host reads the last part: it is a test token, not a secret
    return {"access_token": jwt, "token_type": "bearer", "expires_in": 999999, "expires_at": 4102444800, "refresh_token": "r",
            "user": {"id": role, "aud": "authenticated", "email": role + "@example.com", "email_confirmed_at": "2026-01-01T00:00:00Z", "app_metadata": {}, "user_metadata": {}, "created_at": "2026-01-01T00:00:00Z"}}


def host(path, body=None):
    req = urllib.request.Request(HOST + path, data=json.dumps(body).encode() if body is not None else None, method="POST" if body is not None else "GET", headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read() or b"{}")


class Env:
    def __init__(self, pw, role="admin", spec=None, dialogs="accept"):
        self.info = host("/__reset", spec or {})
        self.browser = pw.chromium.launch()
        self.ctx = self.browser.new_context(viewport={"width": 1100, "height": 900}, service_workers="block")
        if role:
            self.ctx.add_init_script("try{localStorage.setItem('ccu-beta-auth', %s)}catch(e){}" % json.dumps(json.dumps(session(role))))
        self.fail_next = 0
        self.ctx.route(SB + "/**", lambda r, q: r.fulfill(status=200, headers={"Content-Type": "application/json"}, body="{}"))           # sign-out and the like: nothing real is reached
        self.ctx.route(SB + "/functions/v1/**", self.fn)                                                                                 # (the LAST route registered is matched first)
        self.ctx.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!.*supabase\.co).*"), lambda r, q: r.abort())
        self.page = self.ctx.new_page()
        self.errors, self.dialogs = [], []
        self.mode = dialogs
        self.page.on("pageerror", lambda e: self.errors.append(str(e)[:200]))
        self.page.on("dialog", self.on_dialog)

    def on_dialog(self, d):
        self.dialogs.append(d.message)
        d.accept() if self.mode == "accept" else d.dismiss()

    def fn(self, route, request):
        if request.method == "OPTIONS" or self.fail_next <= 0:
            r = route.fetch(url=HOST + "/functions/v1/" + request.url.split("/functions/v1/")[1])
            return route.fulfill(response=r)
        self.fail_next -= 1
        route.abort("connectionfailed")

    def open(self):
        self.page.goto(BASE + "admin/index.html", wait_until="domcontentloaded")
        return self.page

    def tab(self, name):
        self.page.click(f"#sections button[data-s={name}]")

    def state(self):
        return host("/__state")

    def row(self, ref):
        return self.page.locator("#mTbl tbody tr", has_text=ref)

    def text(self, sel):
        return self.page.inner_text(sel)

    def wait_ok(self, text, timeout=10000):
        self.page.wait_for_function("t => { var m = document.getElementById('dok'); return !m.hidden && m.textContent.indexOf(t) >= 0 }", arg=text, timeout=timeout)

    def wait_err(self, text, timeout=10000):
        self.page.wait_for_function("t => { var m = document.getElementById('dmsg'); return !m.hidden && m.textContent.indexOf(t) >= 0 }", arg=text, timeout=timeout)

    def mands(self):
        self.open(); self.page.wait_for_selector("#dash:not([hidden])"); self.tab("mand"); self.page.wait_for_selector("#mTbl table, #mTbl p.note")
        return self.page

    def close(self):
        self.ctx.unroute_all(behavior="wait")                                  # let any request still being forwarded finish before the browser goes away
        assert not self.errors, "page errors: " + "; ".join(self.errors)
        self.browser.close()


RESULTS = []


def scenario(f):
    RESULTS.append(f)
    return f


def mand(st, ref):
    return next(m for m in st["mandates"] if m["ref"] == ref)


def posts(st, suffix=None):
    return [c for c in st["provider_calls"] if c[0] == "POST" and (suffix is None or c[1].endswith(suffix))]


# ----------------------------------------------------------------------------------------------------------------------------------------------- access control
@scenario
def a1_a_signed_out_visitor_sees_only_the_login_form_and_no_data_is_requested(pw):
    e = Env(pw, role=None, spec={"accounts": [{"provider": "active"}]}); p = e.open(); p.wait_for_selector("#login:not([hidden])")
    assert p.is_hidden("#dash"); assert e.state()["hits"] == {}, e.state()["hits"]
    e.close()


@scenario
def a2_a_signed_in_non_administrator_is_refused_and_sees_no_account_data(pw):
    e = Env(pw, role="doctor", spec={"accounts": [{"provider": "active", "email": "secret.person@example.com"}]}); p = e.open()
    e.wait_err("not an administrator")
    e.tab("mand"); e.wait_err("Not allowed")
    html = p.content(); assert "secret.person@example.com" not in html and "sub_AdmUi" not in html, "no account data reaches a non-administrator"
    st = e.state(); assert not st["audit"] and not [c for c in st["provider_calls"]], st
    e.close()


@scenario
def a3_every_mandate_action_is_refused_by_the_server_for_a_non_administrator_even_if_the_page_is_bypassed(pw):
    e = Env(pw, role="doctor", spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.open()
    for act in ["mandate_report", "mandate_verify", "mandate_cancel", "mandate_resolve", "audit_recent", "store_report", "store_recheck", "payment_reconcile"]:
        r = p.evaluate("""async ([a, ref]) => { const s = JSON.parse(localStorage.getItem('ccu-beta-auth')); const r = await fetch('%s/functions/v1/admin-access', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.access_token }, body: JSON.stringify({ action: a, provider_ref: ref, reason: '%s' }) }); return r.status }""" % (SB, REASON), [act, ref])
        assert r == 403, (act, r)
    st = e.state(); assert mand(st, ref)["status"] == "unverified" and not st["provider_calls"], st
    e.close()


@scenario
def a4_an_unverified_email_is_refused_even_when_the_address_is_on_the_administrator_list(pw):
    e = Env(pw, role="unverified", spec={"accounts": [{"provider": "active"}]}); e.open(); e.wait_err("not an administrator")
    assert not e.state()["provider_calls"]
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- the mandate list
@scenario
def b1_the_list_shows_account_reference_and_status_and_escapes_hostile_text(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active", "email": "<img src=x onerror=window.__xss=1>@example.com"}, {"provider": "cancelled"}]}); p = e.mands()
    ref = e.info["accounts"][0]["ref"]; t = e.text("#mTbl")
    assert ref in t and "unverified" in t.lower() and "not read yet" in t and "Not verified yet" in t and "<img src=x" in t, t
    assert p.evaluate("window.__xss === undefined") and p.locator("#mTbl img").count() == 0, "hostile text is shown as text, not run"
    assert e.row(ref).locator("button").all_inner_texts() == ["Verify", "Cancel"]
    e.close()


@scenario
def b2_when_everything_is_verified_the_page_says_so(pw):
    e = Env(pw, spec={"accounts": []}); e.mands(); assert "Every auto-renewal is verified" in e.text("#mTbl")
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- verify
@scenario
def c1_verify_needs_a_reason_and_without_one_nothing_is_sent(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    e.row(ref).locator("button[data-ma=verify]").click(); e.wait_err("reason of at least 10 characters")
    p.fill("#mrs", "too short"); e.row(ref).locator("button[data-ma=verify]").click(); e.wait_err("at least 10")
    st = e.state(); assert "mandate_verify" not in st["hits"] and not st["provider_calls"] and mand(st, ref)["status"] == "unverified", st
    e.close()


@scenario
def c2_verify_active_records_it_reads_only_and_shows_the_administrator_in_the_audit_trail(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}, {"provider": "cancelled"}]}); a, b = [x["ref"] for x in e.info["accounts"]]; p = e.mands()
    p.fill("#mrs", REASON); e.row(a).locator("button[data-ma=verify]").click(); e.wait_ok("status was read")
    st = e.state(); assert mand(st, a)["status"] == "active" and mand(st, a)["provider_status"] == "active" and not mand(st, a)["reconcile_required"]
    assert not posts(st), "verify never writes to the provider"
    assert a not in e.text("#mTbl") and b in e.text("#mTbl"), "a verified mandate leaves the list"
    t = e.text("#auTbl"); assert "admin@ccu.example" in t and "admin_mandate_verify" in t and REASON in t and a in t, t
    e.close()


@scenario
def c3_verify_cancelled_is_recorded_as_cancelled_and_the_paid_access_stays(pw):
    e = Env(pw, spec={"accounts": [{"provider": "cancelled"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=verify]").click(); e.wait_ok("status was read")
    st = e.state(); assert mand(st, ref)["status"] == "cancelled"
    sub = st["subscriptions"][0]; assert sub["auto_renew_status"] is False and sub["subscription_status"] == "active" and sub["expiry_date"] > time.strftime("%Y-%m-%d"), sub
    e.close()


@scenario
def c4_verify_when_the_provider_does_not_know_it_says_not_found_never_cancelled(pw):
    e = Env(pw, spec={"accounts": [{"provider": "missing"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=verify]").click(); e.wait_ok("not found, not as cancelled")
    st = e.state(); m = mand(st, ref); assert m["status"] == "unverified" and m["provider_status"] == "not_found" and m["reconcile_required"], m
    assert ref in e.text("#mTbl") and "does not know this reference" in e.text("#mTbl") and e.row(ref).locator("button").all_inner_texts() == ["Verify", "Cancel", "Mark not found"]
    assert st["subscriptions"][0]["auto_renew_status"] is True, "the person still sees auto-renew on"
    e.close()


@scenario
def c5_verify_when_the_provider_is_unreachable_shows_the_failure_and_changes_nothing(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    host("/__rzp", {"readFailures": 1}); p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=verify]").click(); e.wait_err("Could not do that")
    st = e.state(); assert mand(st, ref)["status"] == "unverified" and mand(st, ref)["last_error"] == "provider_unavailable"
    assert "could not be reached" in e.text("#mTbl"), e.text("#mTbl")
    e.row(ref).locator("button[data-ma=verify]").click(); e.wait_ok("status was read"); assert mand(e.state(), ref)["status"] == "active", "a retry works"
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- cancel
@scenario
def d1_cancel_asks_for_confirmation_and_declining_sends_nothing(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}, dialogs="dismiss"); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=cancel]").click(); time.sleep(0.5)
    assert any("Ask Razorpay to cancel" in m and ref in m for m in e.dialogs), e.dialogs
    st = e.state(); assert "mandate_cancel" not in st["hits"] and not posts(st) and mand(st, ref)["status"] == "unverified", st
    e.close()


@scenario
def d2_cancel_closes_only_when_the_provider_confirms_and_records_who_did_it(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=cancel]").click(); e.wait_ok("confirmed the cancellation")
    st = e.state(); assert mand(st, ref)["status"] == "cancel_requested" and not mand(st, ref)["reconcile_required"], mand(st, ref)
    assert len(posts(st, "/cancel")) >= 1 and all(c[1] == f"/subscriptions/{ref}/cancel" for c in posts(st))
    ev = [x for x in st["events"] if x["ref"] == ref and x["event"] == "admin_cancel"]; assert ev and ev[0]["detail"]["admin"] == "admin@ccu.example" and ev[0]["detail"]["reason"] == REASON and ev[0]["detail"]["outcome"] == "cancelled"
    assert "admin_mandate_cancel" in e.text("#auTbl") and REASON in e.text("#auTbl")
    e.close()


@scenario
def d3_a_failed_cancellation_leaves_the_mandate_open_shows_the_error_and_can_be_retried(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    host("/__rzp", {"cancelFailures": 2}); p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=cancel]").click(); e.wait_err("did not confirm")
    st = e.state(); assert mand(st, ref)["status"] == "unverified" and st["subscriptions"][0]["auto_renew_status"] is True
    assert ref in e.text("#mTbl"), "still listed"
    host("/__rzp", {"cancelFailures": 0}); e.row(ref).locator("button[data-ma=cancel]").click(); e.wait_ok("confirmed the cancellation"); assert mand(e.state(), ref)["status"] == "cancel_requested"
    e.close()


@scenario
def d4_cancel_for_a_reference_the_provider_does_not_know_is_not_treated_as_cancelled(pw):
    e = Env(pw, spec={"accounts": [{"provider": "missing"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=cancel]").click(); e.wait_err("nothing was cancelled")
    st = e.state(); m = mand(st, ref); assert m["status"] == "unverified" and m["provider_status"] == "not_found", m
    assert "does not know this reference" in e.text("#mTbl")
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- mark not found
@scenario
def e1_mark_not_found_is_offered_only_after_the_provider_said_not_found_and_asks_for_confirmation(pw):
    e = Env(pw, spec={"accounts": [{"provider": "missing"}]}, dialogs="dismiss"); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    assert "Mark not found" not in e.text("#mTbl"), "not offered before the provider has answered"
    e.mode = "accept"; p.fill("#mrs", REASON); e.row(ref).locator("button[data-ma=verify]").click(); e.wait_ok("not found")
    e.mode = "dismiss"; e.dialogs.clear(); e.row(ref).locator("button[data-ma=resolve]").click(); time.sleep(0.5)
    assert any("Razorpay dashboard" in m for m in e.dialogs), e.dialogs
    assert "mandate_resolve" not in e.state()["hits"] and mand(e.state(), ref)["status"] == "unverified"
    e.mode = "accept"; e.row(ref).locator("button[data-ma=resolve]").click(); e.wait_ok("Closed in writing")
    st = e.state(); assert mand(st, ref)["status"] == "cancelled" and not mand(st, ref)["reconcile_required"]
    assert ref not in e.text("#mTbl") and "admin_mandate_resolve_not_found" in e.text("#auTbl")
    e.close()


@scenario
def e2_the_server_refuses_to_close_a_mandate_the_provider_has_not_said_is_missing(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.open(); p.wait_for_selector("#dash:not([hidden])")
    r = p.evaluate("""async ([ref]) => { const s = JSON.parse(localStorage.getItem('ccu-beta-auth')); const r = await fetch('%s/functions/v1/admin-access', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.access_token }, body: JSON.stringify({ action: 'mandate_resolve', provider_ref: ref, reason: '%s' }) }); return [r.status, await r.json()] }""" % (SB, REASON), [ref])
    assert r[0] == 409 and r[1]["error"] == "provider_has_not_said_not_found", r; assert mand(e.state(), ref)["status"] == "unverified"
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- double clicks, network failures, navigating away
@scenario
def f1_a_double_click_sends_one_request_and_the_buttons_are_disabled_while_it_runs(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}, {"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    host("/__rzp", {"delay": 700}); p.fill("#mrs", REASON)
    btn = e.row(ref).locator("button[data-ma=cancel]"); btn.dblclick(); time.sleep(0.2)
    assert p.evaluate("[...document.querySelectorAll('#s-mand button')].every(b => b.disabled)"), "every button is disabled while the request runs"
    e.wait_ok("confirmed the cancellation", 15000)
    st = e.state(); assert st["hits"].get("mandate_cancel") == 1, st["hits"]
    assert len([c for c in posts(st) if c[1] == f"/subscriptions/{ref}/cancel"]) == 1, "the provider was asked once"
    assert p.evaluate("[...document.querySelectorAll('#s-mand button')].every(b => !b.disabled)"), "buttons are usable again afterwards"
    e.close()


@scenario
def f2_clicking_two_different_rows_quickly_runs_one_action_not_two(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}, {"provider": "active"}]}); a, b = [x["ref"] for x in e.info["accounts"]]; p = e.mands()
    host("/__rzp", {"delay": 600}); p.fill("#mrs", REASON)
    e.row(a).locator("button[data-ma=cancel]").click(); e.row(b).locator("button[data-ma=cancel]").click(force=True) if False else None
    p.evaluate("(ref) => document.querySelector('button[data-ma=cancel][data-ref=\"' + ref + '\"]').click()", b)      # a second click that reaches the page while the first is still running
    e.wait_ok("confirmed the cancellation", 15000); time.sleep(1.5)
    st = e.state(); assert st["hits"].get("mandate_cancel") == 1, st["hits"]
    e.close()


@scenario
def f3_a_network_failure_shows_an_error_changes_nothing_and_the_page_recovers(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}]}); ref = e.info["accounts"][0]["ref"]; p = e.mands()
    p.fill("#mrs", REASON); e.fail_next = 1; e.row(ref).locator("button[data-ma=verify]").click(); e.wait_err("Could not do that")
    st = e.state(); assert mand(st, ref)["status"] == "unverified" and not st["provider_calls"], st
    assert p.evaluate("[...document.querySelectorAll('#s-mand button')].every(b => !b.disabled)")
    e.row(ref).locator("button[data-ma=verify]").click(); e.wait_ok("status was read"); assert mand(e.state(), ref)["status"] == "active"
    e.close()


@scenario
def f4_moving_between_sections_reloading_or_typing_a_reason_performs_no_action(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}, {"provider": "missing"}]}); p = e.mands()
    p.fill("#mrs", REASON); e.tab("overview"); e.tab("pay"); e.tab("mand"); p.reload(); p.wait_for_selector("#dash:not([hidden])"); e.tab("mand"); p.wait_for_selector("#mTbl table")
    st = e.state(); assert not [k for k in st["hits"] if k in ("mandate_verify", "mandate_cancel", "mandate_resolve", "store_recheck")], st["hits"]
    assert not posts(st) and all(m["status"] == "unverified" for m in st["mandates"]) and not [a for a in st["audit"] if a["action"].startswith("admin_")], st
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- audit trail and store report
@scenario
def g1_the_audit_trail_lists_each_administrator_action_with_who_why_and_outcome(pw):
    e = Env(pw, spec={"accounts": [{"provider": "active"}, {"provider": "missing"}]}); a, b = [x["ref"] for x in e.info["accounts"]]; p = e.mands()
    p.fill("#mrs", "First check of this account today"); e.row(a).locator("button[data-ma=verify]").click(); e.wait_ok("status was read")
    p.fill("#mrs", "Second check of the other account"); e.row(b).locator("button[data-ma=verify]").click(); e.wait_ok("not found")
    rows = e.page.locator("#auTbl tbody tr").all_inner_texts(); assert len(rows) >= 2
    assert any("First check of this account today" in r and a in r and "admin@ccu.example" in r for r in rows), rows
    assert any("Second check of the other account" in r and b in r for r in rows), rows
    e.close()


@scenario
def g2_the_store_report_is_shown_and_the_recheck_needs_a_reason(pw):
    e = Env(pw, spec={"accounts": []}); p = e.mands(); assert "No store purchase needs attention" in e.text("#stTbl")
    p.click("#strc"); e.wait_err("at least 10"); assert "store_recheck" not in e.state()["hits"]
    e.close()


# ----------------------------------------------------------------------------------------------------------------------------------------------- payment screens that already existed
@scenario
def h1_payment_recovery_applies_a_captured_payment_that_has_no_access_and_needs_a_reason(pw):
    e = Env(pw, spec={"unapplied": True}); u = e.info["unapplied"]; p = e.open(); p.wait_for_selector("#dash:not([hidden])"); e.tab("pay"); p.wait_for_selector("#payList table")
    assert u["payment_id"] in e.text("#payList") and "Paid, no access" in e.text("#payList")
    p.fill("#pid", u["payment_id"]); p.click("#prec"); e.wait_err("at least 10"); assert "payment_reconcile" not in e.state()["hits"]
    p.fill("#prs", REASON); p.click("#prec"); e.wait_ok("Recorded in the audit log")
    st = e.state(); assert any(s["user_id"] == u["user_id"] and s["subscription_status"] == "active" for s in st["subscriptions"]), st["subscriptions"]
    assert any(a["action"] == "payment_recovered" and a["actor"] == "admin@ccu.example" and a["detail"]["reason"] == REASON for a in st["audit"]), st["audit"]
    assert u["payment_id"] not in e.text("#payList"), "no longer listed once applied"
    e.close()


@scenario
def h2_revoking_a_specific_payment_records_only_the_refund_the_provider_made_and_asks_to_confirm(pw):
    e = Env(pw, spec={"purchase": "refunded"}); u = e.info["purchase"]; p = e.open(); p.wait_for_selector("#dash:not([hidden])"); e.tab("pay"); p.wait_for_selector("#payList")
    p.fill("#pid", u["payment_id"]); p.fill("#prs", REASON)
    before = len(posts(e.state()))
    e.mode = "dismiss"; p.click("#prev"); time.sleep(0.5); assert any("Only refunds the provider has actually made" in m for m in e.dialogs), e.dialogs
    assert "payment_revoke" not in e.state()["hits"]
    e.mode = "accept"; p.click("#prev"); e.wait_ok("Recorded in the audit log")
    st = e.state(); sub = [s for s in st["subscriptions"] if s["user_id"] == u["user_id"]][0]; assert sub["subscription_status"] in ("refunded", "expired", "revoked") or sub["expiry_date"] < time.strftime("%Y-%m-%d") + "T", sub
    assert any(a["action"] == "admin_refunds_synced" and a["actor"] == "admin@ccu.example" for a in st["audit"]), [a["action"] for a in st["audit"]]
    assert len(posts(st)) == before, "a revoke reads from the provider and never writes to it"
    e.close()


@scenario
def h3_payment_screens_for_a_non_administrator_show_nothing(pw):
    e = Env(pw, role="doctor", spec={"unapplied": True}); u = e.info["unapplied"]; p = e.open(); e.wait_err("not an administrator"); e.tab("pay")
    e.wait_err("Not allowed"); assert u["payment_id"] not in p.content()
    e.close()


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    user = os.environ.get("CCU_HOST_USER") or ("pguser" if os.geteuid() == 0 else "")
    cmd = ["runuser", "-u", user, "--", "node", "host.mjs", str(HOSTPORT)] if user and os.geteuid() == 0 else ["node", "host.mjs", str(HOSTPORT)]
    proc = subprocess.Popen(cmd, cwd=os.path.dirname(__file__), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = []
    threading.Thread(target=lambda: [lines.append(l) for l in proc.stdout], daemon=True).start()
    t0 = time.time()
    while time.time() - t0 < 120 and not any("READY" in l for l in lines):
        if proc.poll() is not None: print("host failed to start:\n" + "".join(lines)[-1500:]); sys.exit(2)
        time.sleep(0.5)
    ok = fail = 0
    try:
        with sync_playwright() as pw:
            for fn in RESULTS:
                if only and only not in fn.__name__:
                    continue
                t1 = time.time()
                try:
                    fn(pw); ok += 1; print(f"PASS {fn.__name__} ({time.time()-t1:.1f}s)")
                except Exception:
                    fail += 1; print(f"FAIL {fn.__name__}\n" + "".join(traceback.format_exc().splitlines(True)[-6:]))
    finally:
        proc.terminate()
        try: proc.wait(timeout=20)
        except Exception: proc.kill()
    print(f"\n{ok} passed, {fail} failed")
    sys.exit(1 if fail else 0)


if __name__ == "__main__":
    main()
