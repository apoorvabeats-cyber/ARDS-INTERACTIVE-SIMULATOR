// Runs under Deno (the runtime Supabase Edge Functions use). Loads the PRODUCTION modules exactly as the Edge Functions do and drives them with the fixtures from run-apple-deno.mjs.
// What this proves: the Apple library loads and works through `npm:` in Deno; chain, pinning, signature, bundle, environment and OCSP (against real openssl responders) behave as in Node.
// What it does NOT prove: anything about Apple's real certificates or OCSP servers (they are unreachable from this sandbox), or Supabase's hosted Deno build (this is a local Deno binary).
import * as official from "npm:@apple/app-store-server-library@3.1.0";
import * as jsrsasign from "npm:jsrsasign@11.1.5";
import { X509Certificate } from "node:crypto";
import nodeAssert from "node:assert/strict";            // (jsr.io is not needed: nothing but the npm registry is reachable from the sandbox)
const assert = (v: unknown, m?: string) => nodeAssert.ok(v, m);
const assertEquals = (a: unknown, b: unknown) => nodeAssert.deepEqual(a, b);
async function assertRejects(fn: () => Promise<unknown>, cls?: unknown, code?: string) { let err: unknown = null; try { await fn(); } catch (e) { err = e; } if (!err) throw new Error("expected a rejection"); if (code) nodeAssert.equal((err as AppleVerifyError).code, code); return err; }
import { AppleVerifyError } from "../../supabase/functions/_shared/appleerror.mjs";
import { makeAppleVerifier, chooseAppleLib, probeX509, APPLE_ROOT_CA_G3_DER_B64, APPLE_ROOT_CA_G3_SHA256, sha256Colon } from "../../supabase/functions/_shared/applejws.mjs";
import { makeAppleApi } from "../../supabase/functions/_shared/appleapi.mjs";
import { makePureAppleLib } from "../../supabase/functions/_shared/applepure.mjs";

const fx = JSON.parse(await Deno.readTextFile(Deno.env.get("FIXTURES")!));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
// APPLE_BACKEND = official | pure | auto (default: what storeio.ts picks at runtime, by probing this Deno). The runner executes pure and auto on every Deno version, official where the runtime supports it.
const pure = makePureAppleLib(jsrsasign);
const chosen = chooseAppleLib({ official, pure, X509Certificate, der: unb64(APPLE_ROOT_CA_G3_DER_B64) });
const want = Deno.env.get("APPLE_BACKEND") ?? "auto";
const lib: any = want === "official" ? official : want === "pure" ? pure : chosen.lib;
console.log(`Deno ${Deno.version.deno}: backend under test = ${want === "auto" ? "auto -> " + chosen.backend : want}; probe missing = [${chosen.missing.join(",")}]`);

Deno.test("runtime: the Apple library loads through npm: and exposes the verifier", () => {
  assertEquals(typeof (official as any).SignedDataVerifier, "function"); assert(typeof Deno.version.deno === "string");
});

Deno.test("probe: reports exactly whether this runtime can run the official library, and the choice follows it", () => {
  const p = probeX509(X509Certificate, unb64(APPLE_ROOT_CA_G3_DER_B64));
  assertEquals(chosen.backend, p.ok ? "official" : "pure"); assertEquals(chosen.missing, p.missing);
  // a runtime lacking X509Certificate members (Deno 2.1.4): simulated, so this is checked on every version
  class Lacking { constructor(_: Uint8Array) {} get raw() { throw new Error("Not implemented"); } toString() { throw new Error("Not implemented"); } }
  const sim = probeX509(Lacking as any, unb64(APPLE_ROOT_CA_G3_DER_B64)); assertEquals(sim.ok, false); assert(sim.missing.includes("raw") && sim.missing.includes("verify"));
  assertEquals(chooseAppleLib({ official, pure, X509Certificate: Lacking as any, der: unb64(APPLE_ROOT_CA_G3_DER_B64) }).backend, "pure");
  let err: any = null; try { chooseAppleLib({ official, pure: undefined, X509Certificate: Lacking as any, der: unb64(APPLE_ROOT_CA_G3_DER_B64) }); } catch (e) { err = e; }
  assert(err instanceof AppleVerifyError && String(err.code).startsWith("not_configured:runtime_unsupported"), "no usable implementation: fail closed as not configured");
});

for (const c of fx.cases) {
  Deno.test("apple verification in Deno: " + c.name, async () => {
    const v = await makeAppleVerifier({ lib, bundleId: fx.bundle, appAppleId: fx.appId, environments: c.environments ?? ["Sandbox", "Production"], rootsDer: [unb64(c.rootDerB64)], trustedSha256: [c.rootSha256], onlineChecks: c.online, jsr: jsrsasign });
    const runs = c.only === "tx" ? [() => v.transaction(c.tx)] : [() => v.transaction(c.tx), () => v.notification(c.note)];     // "only tx": the fixture's notification is valid, just the transaction is wrong
    for (const run of runs) {
      if (c.expect.ok) { assert(await run()); continue; }
      const e = await assertRejects(run) as AppleVerifyError;
      assert(e instanceof AppleVerifyError, "an AppleVerifyError, got " + e);
      assertEquals(e.code, c.expect.code); assertEquals(!!e.retryable, !!c.expect.retryable);
    }
  });
}

Deno.test("pinning: Apple Root CA G3 as embedded parses in Deno and matches Apple's published fingerprint", async () => {
  assertEquals(await sha256Colon(unb64(APPLE_ROOT_CA_G3_DER_B64)), APPLE_ROOT_CA_G3_SHA256);
  assertEquals(APPLE_ROOT_CA_G3_SHA256, "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79");
  const v = await makeAppleVerifier({ lib, bundleId: fx.bundle, appAppleId: fx.appId, jsr: jsrsasign });          // the production defaults: Apple's root, revocation checks ON, Production ONLY
  assertEquals(v.environments, ["Production"]);
  const err = await assertRejects(() => v.transaction(fx.testChainJws)) as AppleVerifyError;       // data signed by the test chain must not be accepted by the production-pinned verifier
  assertEquals(err.code, "signature_or_chain_invalid"); assertEquals(!!err.retryable, false);
  const bad = unb64(APPLE_ROOT_CA_G3_DER_B64); bad[bad.length - 5] ^= 1;
  await assertRejects(() => makeAppleVerifier({ lib, bundleId: fx.bundle, appAppleId: fx.appId, rootsDer: [bad], jsr: jsrsasign }), AppleVerifyError, "untrusted_root_certificate");
});

Deno.test("storeio.ts (the real wiring, with npm:@supabase/supabase-js and Deno.env) builds the verifier and refuses unverifiable data", async () => {
  Deno.env.set("APPLE_BUNDLE_ID", fx.bundle); Deno.env.set("APPLE_APP_ID", String(fx.appId));
  const io = await import("../../supabase/functions/_shared/storeio.ts");
  const v = await io.appleVerifier(); assertEquals(v.environments, ["Production"]);
  const e = await assertRejects(() => io.appleVerifyNotification(fx.testChainJws)) as AppleVerifyError; assertEquals(e.code, "signature_or_chain_invalid");
  const api = makeAppleApi({ get: async () => ({ ok: true, status: 200, data: { signedTransactionInfo: fx.testChainJws } }), verifier: v });
  await assertRejects(() => api.transaction("2000000000000001"), AppleVerifyError);
});
