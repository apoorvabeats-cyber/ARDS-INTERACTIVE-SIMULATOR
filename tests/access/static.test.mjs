// Static safety checks for the access-management work. Run: node --test tests/access/static.test.mjs
// They read the repository's files; they never touch the network or a database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CCU = join(ROOT, "critical-care-universe"), FN = join(ROOT, "supabase/functions");
const read = (p) => readFileSync(p, "utf8");
function walk(dir, ok, out = []) {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git") continue;
    const p = join(dir, n), st = statSync(p);
    if (st.isDirectory()) walk(p, ok, out); else if (ok(p)) out.push(p);
  }
  return out;
}
const frontEnd = () => walk(CCU, (p) => /\.(js|mjs|html|css|json|webmanifest)$/.test(p) && !p.includes("/auth/vendor/") && !p.includes("/vendor/") && !/\.test\.mjs$/.test(p));

test("no secret, private key or live gateway key appears in any front-end file", () => {
  const bad = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /rzp_live_[A-Za-z0-9]+/, /rzp_test_[A-Za-z0-9]{8,}/, /RAZORPAY_KEY_SECRET\s*[:=]\s*["'][^"']{6,}/, /RAZORPAY_WEBHOOK_SECRET\s*[:=]\s*["'][^"']{6,}/, /sb_secret_[A-Za-z0-9_]+/, /"private_key"\s*:\s*"-----/, /SUPABASE_SERVICE_ROLE_KEY\s*[:=]\s*["'][^"']{10,}/];
  for (const f of frontEnd()) { const s = read(f); for (const re of bad) assert.ok(!re.test(s), `${relative(ROOT, f)} matches ${re}`); }
});
test("the public key in config.js is not a service_role key", () => {
  const cfg = read(join(CCU, "auth/config.js")), k = /supabaseAnonKey:\s*"([^"]+)"/.exec(cfg)[1];
  assert.ok(!/service_role/i.test(k));
  if (k.split(".").length === 3) assert.notEqual(JSON.parse(Buffer.from(k.split(".")[1], "base64url").toString()).role, "service_role");
});
test("front-end access code holds no bank account, IFSC or card handling", () => {
  for (const f of ["auth/access.js", "auth/guard.js", "auth/gate.js", "admin/index.html"]) {
    const s = read(join(CCU, f));
    assert.ok(!/\bIFSC\b/i.test(s), f); assert.ok(!/account[_ ]?number/i.test(s.replace(/user account number/gi, "")), f);
    assert.ok(!/cvv|card_number|cardnumber/i.test(s), f);
  }
});
test("the front end never says how much time was used and never marks anything paid by itself", () => {
  const s = read(join(CCU, "auth/access.js"));
  assert.ok(!/seconds_used|secondsUsed\s*[:=]/.test(s.replace(/\/\*[\s\S]*?\*\//g, "")), "no client-written usage");
  assert.match(s, /fn\("verify-payment"/);
  assert.match(s, /e\.access === "paid"/, "payment success is confirmed from the server's entitlement, not the checkout callback");
  assert.ok(!/granted\([^)]*resp/.test(s), "the checkout callback never grants access directly");
});

const TABLES = ["ccu_config", "user_trials", "trial_email_ledger", "user_subscriptions", "payment_transactions", "payment_events", "access_audit_log"];
test("every new table has row level security and browsers can at most read their own rows", () => {
  const sql = read(join(ROOT, "supabase/sql/ccu-access-migration.sql"));
  for (const t of TABLES) {
    assert.match(sql, new RegExp(`alter table public\\.${t} enable row level security`), t);
    assert.match(sql, new RegExp(`revoke all on public\\.${t} from anon`), t + " anon");
  }
  assert.ok(!/to anon/i.test(sql.replace(/revoke[^;]*;/gi, "")), "nothing is granted to anon");
  assert.ok(!/create policy[^;]*for (insert|update|delete|all)/i.test(sql), "no write policy for browsers");
  for (const t of ["trial_email_ledger", "payment_events", "access_audit_log"]) assert.match(sql, new RegExp(`revoke all on public\\.${t} from anon, authenticated`), t + " invisible");
  for (const t of ["user_trials", "user_subscriptions", "payment_transactions"]) assert.match(sql, new RegExp(`create policy ${t}_read_own on public\\.${t} for select to authenticated using \\(auth\\.uid\\(\\) = user_id\\)`), t);
});
test("there is exactly one plan and no six or twelve month product anywhere", () => {
  const files = [...walk(FN, (p) => /\.(ts|mjs)$/.test(p) && !p.endsWith(".test.mjs")), ...walk(join(ROOT, "supabase/sql"), (p) => p.endsWith(".sql")), ...frontEnd().filter((p) => /\/(auth|admin|legal|home|shell)\//.test(p) || p.endsWith("/index.html"))];
  for (const f of files) { const s = read(f); assert.ok(!/\b(6|12|six|twelve)[ _-]?(month|mo)\b|half[- ]year|annual|yearly|CCU_6|CCU_12|CCU_YEAR/i.test(s), relative(ROOT, f)); }
  assert.match(read(join(ROOT, "supabase/sql/ccu-access-migration.sql")), /plan_id\s+text\s+not null default 'CCU_MONTHLY'/);
  assert.match(read(join(ROOT, "supabase/sql/ccu-access-migration.sql")), /plan_price_paise\s+int\s+not null default 58000/);
});

const PUBLIC = new Set(["payment-webhook", "google-play-notifications", "apple-notifications"]);
const fns = () => readdirSync(FN).filter((d) => !d.startsWith("_") && existsSync(join(FN, d, "index.ts")));
test("every user-facing Edge Function authenticates through serve(), and only the three provider endpoints are public", () => {
  for (const d of fns()) {
    const s = read(join(FN, d, "index.ts"));
    if (PUBLIC.has(d)) { assert.match(s, /servePublic\(/, d); continue; }
    if (d === "admin-beta" || d === "delete-account") { assert.match(s, /auth\.getUser\(/, d); continue; }
    assert.match(s, /\bserve\(/, d); assert.ok(!/servePublic/.test(s), d);
  }
  assert.match(read(join(FN, "admin-access/index.ts")), /\{\s*admin:\s*true\s*\}\);\s*$/m);
});
test("webhooks verify the sender before acting, and read the payment again from the provider", () => {
  const w = read(join(FN, "payment-webhook/index.ts"));
  assert.ok(w.indexOf("verifyWebhookSignature") < w.indexOf("JSON.parse(raw)"), "signature checked on the raw body before parsing");
  assert.match(w, /payment_events/); assert.match(w, /razorpay\("\/payments\//); assert.match(w, /checkPayment\(/);
  const g = read(join(FN, "google-play-notifications/index.ts"));
  assert.match(g, /tokeninfo/); assert.match(g, /GOOGLE_PUBSUB_AUDIENCE/); assert.match(g, /googleSubscription\(token\)/);
  const a = read(join(FN, "apple-notifications/index.ts"));
  assert.match(a, /appleSubscriptionByTransaction\(/); assert.ok(!/settleStore\([^)]*outer/.test(a), "Apple's notification body is never the source of the state");
});
test("payment amount comes from the server, and access is granted only after server-side verification", () => {
  const c = read(join(FN, "create-payment-order/index.ts"));
  assert.ok(!/body\.(amount|price)/.test(c), "a price sent by the browser is ignored");
  assert.match(c, /accept_terms/); assert.match(c, /auto_renew_consent/);
  const v = read(join(FN, "verify-payment/index.ts"));
  assert.match(v, /verifyCheckoutSignature/); assert.match(v, /checkPayment/); assert.match(v, /attempt\.user_id !== caller\.id/);
  assert.match(read(join(FN, "_shared/payio.ts")), /claimCapture/, "duplicate protection");
});
test("administrators cannot change their own beta access", () => {
  assert.match(read(join(FN, "admin-access/index.ts")), /id === caller\.id\)[^;]*cannot_change_own_access/);
  assert.match(read(join(FN, "admin-beta/index.ts")), /id === u\.id\)[^;]*cannot_change_own_access/);
});
test("the service-role key and gateway secrets are never logged or returned", () => {
  for (const f of walk(FN, (p) => /\.(ts|mjs)$/.test(p) && !p.endsWith(".test.mjs"))) {
    const s = read(f);
    for (const m of s.matchAll(/console\.(log|error|warn)\([^)]*\)/g)) assert.ok(!/KEY|SECRET|TOKEN|PRIVATE|token\b/i.test(m[0].replace(/fn_error|store_read_failed|gateway_read_failed/g, "")), relative(ROOT, f) + ": " + m[0]);
  }
});
test("deleting an account keeps the trial ledger so a re-registered email cannot reset the trial", () => {
  const s = read(join(FN, "delete-account/index.ts"));
  assert.match(s, /trial_email_ledger/); assert.ok(s.indexOf("trial_email_ledger") < s.indexOf("admin.auth.admin.deleteUser"));
});

test("Home buttons are covered by one delegated listener, and app pages carry the guard", () => {
  assert.match(read(join(CCU, "home/index.html")), /id="stage" data-ccu-home/);
  assert.match(read(join(CCU, "shell/index.html")), /id="home"[^>]*data-ccu-home/);
  const a = read(join(CCU, "auth/access.js"));
  assert.match(a, /document\.addEventListener\("click", onTap, true\)/);
  assert.equal((a.match(/addEventListener\("click"/g) || []).length >= 1, true);
  for (const p of ["universe/living-command.html", "universe/nexus.html", "universe/avatar-creator.html", "universe/memory-lab/index.html", "universe/pathodynamics/index.html", "home/index.html", "home-preview/index.html", "shell/index.html"]) assert.match(read(join(CCU, p)), /auth\/guard\.js/, p);
});
test("the single-file bundles for dashboard deployment are up to date", () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/bundle-edge-functions.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

// ---------------------------------------------------------------- PR #59 corrections
test("only a tap on Home starts the trial: no page, guard or option starts it by opening", () => {
  const g = read(join(CCU, "auth/guard.js")), a = read(join(CCU, "auth/access.js"));
  assert.ok(!/startNow/.test(g + a), "the startNow shortcut is gone");
  assert.ok(!/A\.run\([^)]*,\s*\{/.test(g), "the guard passes no options to run()");
  const nostrip = a.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal((nostrip.match(/startTrial\(\)/g) || []).length >= 1, true);
  // startTrial() is reached from exactly: the Home tap handler, resuming a trial that was already started, taking a trial back from another screen,
  // re-starting after the server says "not running", and coming back from the background / a lost connection. Never from load or login.
  assert.match(a, /if \(ev\.isTrusted === false\) return;/, "script-made clicks do not count");
  assert.match(g, /awaitHomeStart/);
});
test("a trial that has not started never gets premium file links or free use of a module page", () => {
  const fn = read(join(FN, "get-asset-url/index.ts")), as = read(join(FN, "_shared/assets.mjs"));
  assert.match(fn, /serve\(/); assert.ok(!/servePublic/.test(fn));
  assert.match(fn, /assetAccess\(/); assert.match(as, /trialLive\(/);
  assert.match(fn, /createSignedUrl\(p, TTL\)/); assert.match(fn, /const TTL = 300;/);
});
test("the premium bucket is private and has no browser policy", () => {
  const sql = read(join(ROOT, "supabase/sql/ccu-premium-bucket.sql"));
  assert.match(sql, /'ccu-premium', 'ccu-premium', false/); assert.ok(!/public\s*=\s*true|, true\)/i.test(sql.replace(/--.*$/gm, "")));
  assert.ok(!/create policy/i.test(sql.replace(/--.*$/gm, "")), "no policy is created for the bucket");
});
test("every file listed as protected exists in the repository and is a premium-tier file", () => {
  const m = JSON.parse(read(join(CCU, "auth/protected-assets.json")));
  assert.ok(m.protected.length > 0);
  for (const p of m.protected) { assert.ok(existsSync(join(ROOT, p)), p); assert.ok(/\.(mp4|webm|glb|mp3|wav)$/.test(p), p); }
});
test("a signed-in browser can only read beta_access, so a trial user cannot approve themselves", () => {
  const sql = read(join(ROOT, "supabase/sql/ccu-access-migration.sql"));
  assert.match(sql, /revoke insert, update, delete, truncate, references, trigger on table public\.beta_access from authenticated/);
  assert.match(sql, /grant select on table public\.beta_access to authenticated/);
  for (const f of ["gate.js", "guard.js", "access.js"]) assert.ok(!/from\("beta_access"\)\.(insert|update|upsert|delete)/.test(read(join(CCU, "auth", f))), f);
});
test("store product ids are lowercase (Google allows nothing else) and configurable", () => {
  const st = read(join(FN, "_shared/stores.mjs")); assert.match(st, /STORE_PRODUCT = "ccu_monthly"/);
  for (const f of ["verify-google-purchase", "google-play-notifications"]) assert.match(read(join(FN, f, "index.ts")), /GOOGLE_PRODUCT_ID/, f);
  for (const f of ["verify-apple-transaction", "apple-notifications"]) assert.match(read(join(FN, f, "index.ts")), /APPLE_PRODUCT_ID/, f);
});
test("the admin page keeps working with admin-beta until admin-access is deployed", () => {
  const a = read(join(CCU, "admin/index.html")); assert.match(a, /LEGACY/); assert.match(a, /admin-beta/);
});
