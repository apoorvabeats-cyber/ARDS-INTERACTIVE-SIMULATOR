// Staging safety gates. Run BEFORE any external test. Nothing here changes anything: offline gates only read the environment you give it; online gates (only if every offline gate passed) make
// three read-only calls to the Supabase project you declared as staging. It never prints a secret, a key, a token or an e-mail address: only gate names, pass/fail and a short reason.
//
// A project is NOT staging because its name or URL says so. It is staging only if ALL of these agree: the project reference you declared as staging is the one in SUPABASE_URL, it differs from the
// production reference you declared, a named person confirmed that reference, AND the database itself says it is a staging deployment (ccu_store_mode() = 'staging', which only an administrator
// can set, with SQL). Any doubt is a failure.
//
//   export STAGING_PROJECT_REF=abcdefghijklmnop            # the 20-letter ref of the project you created for staging
//   export PRODUCTION_PROJECT_REF=qrstuvwxyzabcdef         # the production project's ref (so the script can refuse it)
//   export CCU_STAGING_CONFIRMED_REF=abcdefghijklmnop      # you re-type the ref to confirm it: a second, independent statement
//   export CCU_STAGING_CONFIRMED_BY="Your name"
//   export CCU_STAGING_TEST_EMAIL_DOMAIN=ccu-staging.example     # the only e-mail domain staging may contain
//   export CCU_STAGING_MAIL=disabled|sink                   # staging e-mail cannot reach customers (see STAGING-GUIDE.md)
//   export CCU_STAGING_WEBHOOK_URLS="https://<ref>.supabase.co/functions/v1/payment-webhook,..."
//   export CCU_GOOGLE_LICENSE_TESTER_CONFIRMED=yes          # the Google account used is a licence tester on the test track
//   (the staging secrets themselves -- SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RAZORPAY_*, APPLE_*, GOOGLE_* -- come from your shell / secret store, never from a file in the repository)
//   node staging-gates.mjs            # all gates;   node staging-gates.mjs --offline    # offline gates only
import { pathToFileURL } from 'node:url';

const REF = /^[a-z]{20}$/;
const refOf = (url) => { try { const u = new URL(url); const m = /^([a-z]{20})\.supabase\.co$/.exec(u.hostname); return u.protocol === 'https:' && m ? m[1] : null; } catch { return null; } };
const ok = (id, name, detail = '') => ({ id, name, ok: true, detail });
const bad = (id, name, detail) => ({ id, name, ok: false, detail });

/** Gates that look only at the environment. */
export function offlineGates(env) {
  const g = [], url = env.SUPABASE_URL || '', ref = refOf(url);
  // 1. project reference
  if (!REF.test(env.STAGING_PROJECT_REF || '') || !REF.test(env.PRODUCTION_PROJECT_REF || '')) g.push(bad(1, 'Supabase project reference', 'declare STAGING_PROJECT_REF and PRODUCTION_PROJECT_REF (20 lowercase letters each)'));
  else if (env.STAGING_PROJECT_REF === env.PRODUCTION_PROJECT_REF) g.push(bad(1, 'Supabase project reference', 'the staging and production references are the same project'));
  else if (ref !== env.STAGING_PROJECT_REF) g.push(bad(1, 'Supabase project reference', ref === env.PRODUCTION_PROJECT_REF ? 'SUPABASE_URL is the PRODUCTION project' : 'SUPABASE_URL does not belong to the declared staging project'));
  else if (env.CCU_STAGING_CONFIRMED_REF !== ref || !(env.CCU_STAGING_CONFIRMED_BY || '').trim()) g.push(bad(1, 'Supabase project reference', 'no named person has re-confirmed the reference (CCU_STAGING_CONFIRMED_REF / CCU_STAGING_CONFIRMED_BY)'));
  else g.push(ok(1, 'Supabase project reference', 'declared, differs from production, confirmed by a named person'));
  // 2. API base URL
  const fnBase = ref ? `https://${ref}.supabase.co/functions/v1/` : null;
  g.push(ref && ref === env.STAGING_PROJECT_REF ? ok(2, 'API base URL', 'the staging project\'s own https address') : bad(2, 'API base URL', 'SUPABASE_URL is not https://<staging-ref>.supabase.co'));
  // 4. payment credentials are test credentials
  const kid = env.RAZORPAY_KEY_ID || '';
  const apple = env.APPLE_ENVIRONMENTS ? env.APPLE_ENVIRONMENTS.split(',').map((s) => s.trim()).filter(Boolean) : null;
  if (/^rzp_live_/.test(kid)) g.push(bad(4, 'Payment credentials are test credentials', 'a LIVE Razorpay key is set'));
  else if (!/^rzp_test_/.test(kid) || !env.RAZORPAY_KEY_SECRET || !env.RAZORPAY_WEBHOOK_SECRET || !/^plan_/.test(env.RAZORPAY_PLAN_ID || '')) g.push(bad(4, 'Payment credentials are test credentials', 'need rzp_test_ key id, key secret, webhook secret and a test plan id'));
  else g.push(ok(4, 'Payment credentials are test credentials', 'rzp_test_ key, webhook secret and plan present (values not shown)'));
  // 5. webhook endpoints are staging endpoints
  const hooks = (env.CCU_STAGING_WEBHOOK_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!fnBase || !hooks.length) g.push(bad(5, 'Webhook endpoints are staging endpoints', 'list the staging webhook URLs in CCU_STAGING_WEBHOOK_URLS'));
  else if (hooks.some((h) => !h.startsWith(fnBase))) g.push(bad(5, 'Webhook endpoints are staging endpoints', 'a webhook URL is not under the staging project\'s functions address'));
  else g.push(ok(5, 'Webhook endpoints are staging endpoints', hooks.length + ' endpoint(s) under the staging project'));
  // 6. Apple environment is Sandbox
  if (apple && (apple.length !== 1 || apple[0] !== 'Sandbox')) g.push(bad(6, 'Apple environment is Sandbox', 'APPLE_ENVIRONMENTS must be unset or exactly "Sandbox" on staging'));
  else g.push(ok(6, 'Apple environment is Sandbox (offline part)', 'the database store mode is checked online (gate 3)'));
  // 7. Google licence tester
  g.push(env.CCU_GOOGLE_LICENSE_TESTER_CONFIRMED === 'yes' && env.GOOGLE_PACKAGE_NAME ? ok(7, 'Google account is a licence tester', 'confirmed by you; package name set') : bad(7, 'Google account is a licence tester', 'set CCU_GOOGLE_LICENSE_TESTER_CONFIRMED=yes only after checking Play Console > License testing, and GOOGLE_PACKAGE_NAME'));
  // 9. staging e-mail cannot reach customers
  const mail = env.CCU_STAGING_MAIL;
  if (mail === 'disabled') g.push(env.BREVO_API_KEY ? bad(9, 'Staging e-mail cannot reach customers', 'CCU_STAGING_MAIL=disabled but a mail key is set') : ok(9, 'Staging e-mail cannot reach customers', 'no mail key: the functions send nothing'));
  else if (mail === 'sink') g.push(env.BREVO_API_KEY && env.MAIL_FROM && (env.CCU_STAGING_TEST_EMAIL_DOMAIN || '') ? ok(9, 'Staging e-mail cannot reach customers', 'sink account confirmed by you; staging users may only use the test domain (gate 10)') : bad(9, 'Staging e-mail cannot reach customers', 'sink mode needs BREVO_API_KEY, MAIL_FROM and a test e-mail domain'));
  else g.push(bad(9, 'Staging e-mail cannot reach customers', 'set CCU_STAGING_MAIL to disabled (no mail key) or sink (a test-only mail account)'));
  return g;
}

/** Gates that ask the staging database. Read-only: three calls, nothing written. */
export async function onlineGates(env, fetchFn = fetch) {
  const g = [], base = env.SUPABASE_URL.replace(/\/$/, ''), h = { apikey: env.SUPABASE_SERVICE_ROLE_KEY || '', authorization: 'Bearer ' + (env.SUPABASE_SERVICE_ROLE_KEY || ''), 'content-type': 'application/json' };
  if (!env.SUPABASE_SERVICE_ROLE_KEY) return [bad(3, 'Database points to staging', 'SUPABASE_SERVICE_ROLE_KEY (the STAGING key) is not set')];
  const call = async (path, body) => { try { const r = await fetchFn(base + path, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) }); return { status: r.status, data: await r.json().catch(() => null) }; } catch { return { status: 0, data: null }; } };
  const mode = await call('/rest/v1/rpc/ccu_store_mode', {});
  g.push(mode.status === 200 && mode.data === 'staging' ? ok(3, 'Database points to staging', 'ccu_store_mode() = staging') : bad(3, 'Database points to staging', mode.status === 200 ? 'the database says "' + String(mode.data).slice(0, 12) + '", not staging' : 'could not read the store mode (HTTP ' + mode.status + ')'));
  const prod = await call('/rest/v1/rpc/ccu_store_env_allowed', { p_env: 'Production' }), sand = await call('/rest/v1/rpc/ccu_store_env_allowed', { p_env: 'Sandbox' });
  g.push(prod.status === 200 && prod.data === false && sand.data === true ? ok(8, 'Test transactions cannot be recorded as Production', 'Production store transactions are refused here, Sandbox/Test accepted; this database holds no production ledger (gate 1)') : bad(8, 'Test transactions cannot be recorded as Production', 'the environment rules are not the staging rules'));
  const dom = (env.CCU_STAGING_TEST_EMAIL_DOMAIN || '').toLowerCase();
  const rows = await call('/rest/v1/beta_access?select=email&limit=1000');
  if (rows.status !== 200 || !Array.isArray(rows.data)) g.push(bad(10, 'No production customer data', 'could not read the account list (HTTP ' + rows.status + ')'));
  else { const foreign = rows.data.filter((r) => !dom || !String(r.email || '').toLowerCase().endsWith('@' + dom)).length; g.push(foreign === 0 ? ok(10, 'No production customer data', rows.data.length + ' account(s), all on the test e-mail domain') : bad(10, 'No production customer data', foreign + ' of ' + rows.data.length + ' account(s) are NOT on the test e-mail domain; stop and investigate (addresses not shown)')); }
  return g;
}

export async function runGates(env, { offline = false, fetchFn } = {}) {
  const off = offlineGates(env), sort = (r) => r.sort((a, b) => a.id - b.id);
  if (offline || !off.every((x) => x.ok)) return { results: sort(off), onlineSkipped: true, pass: false };                  // an offline-only run is never a clearance
  const results = sort([...off, ...(await onlineGates(env, fetchFn))]);
  return { results, onlineSkipped: false, pass: results.length === 10 && results.every((x) => x.ok) };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const offline = process.argv.includes('--offline');
  const r = await runGates(process.env, { offline });
  for (const x of r.results) console.log(`${x.ok ? 'PASS' : 'FAIL'}  gate ${x.id}: ${x.name}${x.detail ? ' - ' + x.detail : ''}`);
  if (r.onlineSkipped) console.log(offline ? '\nOffline gates only (--offline). The online gates (3, 8, 10) were NOT run. This is not a clearance to test.' : '\nOnline gates were NOT run because an offline gate failed. Do not run any external test.');
  console.log(r.pass ? '\nALL GATES PASSED. You may begin the staging scenarios.' : '\nNOT CLEARED. Do not run any external test. Fix the failures above (or stop and report the doubt).');
  process.exit(r.pass ? 0 : 1);
}
