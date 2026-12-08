// While the access Edge Functions are not deployed (config accessFunctions:false) the browser must not call them at all:
// a call to a missing function fails the browser's CORS preflight and shows "We cannot reach the server". Run: node --test tests/access/legacy-flag.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CCU = join(resolve(dirname(fileURLToPath(import.meta.url)), "../.."), "critical-care-universe");
const read = (p) => readFileSync(join(CCU, p), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));      /* values made inside the vm context have another Object prototype */

function load(flagValue, fetchImpl) {
  const calls = [];
  const noop = () => {};
  const el = () => ({ style: {}, classList: { add: noop, remove: noop }, appendChild: noop, setAttribute: noop, addEventListener: noop, remove: noop });
  const win = { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  const ctx = { window: win, document: { addEventListener: noop, createElement: el, head: el(), body: el(), documentElement: el(), getElementById: () => null, querySelector: () => null, hidden: false, readyState: "complete" },
    navigator: {}, location: { href: "https://x.test/critical-care-universe/", search: "" }, sessionStorage: { getItem: () => null, setItem: noop }, localStorage: { getItem: () => null, setItem: noop },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, console, Promise, Date, JSON, Math, URL, URLSearchParams,
    fetch: async (u, o) => { calls.push(String(u)); return fetchImpl(u, o); } };
  win.window = win; vm.createContext(ctx);
  vm.runInContext(read("auth/config.js"), ctx);
  if (flagValue === "absent") delete win.CCU_AUTH_CONFIG.accessFunctions; else if (flagValue !== "config") win.CCU_AUTH_CONFIG.accessFunctions = flagValue;
  vm.runInContext(read("auth/access.js"), ctx);
  const sb = { auth: { onAuthStateChange: noop, getSession: async () => ({ data: { session: { access_token: "t" } } }) } };
  win.ccuAccess.init({ sb, cfg: win.CCU_AUTH_CONFIG });
  return { A: win.ccuAccess, calls, cfg: win.CCU_AUTH_CONFIG };
}

test("production config turns the access functions on (the flag is not false)", () => {
  assert.doesNotMatch(read("auth/config.js"), /accessFunctions:\s*false/);
});
test("with the production config as it is, entitle() asks the server (get-entitlement)", async () => {
  const { A, calls } = load("config", async () => ({ ok: true, status: 200, json: async () => ({ ok: true, access: "beta" }) }));
  assert.equal((await A.entitle()).access, "beta");
  assert.equal(calls.length, 1); assert.match(calls[0], /\/functions\/v1\/get-entitlement$/);
});
test("with accessFunctions:false entitle() answers legacy and makes no network call", async () => {
  const { A, calls } = load(false, async () => { throw new TypeError("preflight failed"); });
  assert.deepEqual(plain(await A.entitle()), { legacy: true });
  assert.equal(calls.length, 0);
});
test("when the flag is absent or true, entitle() still asks the server (404 means legacy, a network failure is an error)", async () => {
  for (const v of ["absent", true]) {
    const a = load(v, async () => ({ ok: false, status: 404, json: async () => ({}) }));
    assert.deepEqual(plain(await a.A.entitle()), { legacy: true }); assert.equal(a.calls.length, 1); assert.match(a.calls[0], /\/functions\/v1\/get-entitlement$/);
    const b = load(v, async () => { throw new TypeError("network"); });
    const r = await b.A.entitle(); assert.equal(r.error, true); assert.equal(r.network, true);
  }
});
test("the admin page does not call admin-access while accessFunctions is false, and the page version of config.js was bumped with the flag change", () => {
  const admin = read("admin/index.html");
  assert.match(admin, /C\.accessFunctions === false\) \{ legacyOnly = true/);
  assert.ok(/auth\/config\.js\?v=20261208b/.test(admin) && /auth\/config\.js\?v=20261208b/.test(read("index.html")) && /auth\/access\.js\?v=20261208a/.test(read("index.html")));
});
