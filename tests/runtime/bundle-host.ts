// Runs ONE deployed Edge bundle (supabase/functions-bundled/<name>.ts) exactly as the bundle is, under the Deno binary chosen by the caller.
// The only things changed are the edges of the sandbox: provider hosts are redirected to a local fake (no real provider is ever contacted; any other outbound host is refused),
// and Deno.serve is pinned to a local port. No bundle code is modified. Usage: deno run -A bundle-host.ts <absolute path to the bundle>   (env: WORLD, PORT)
const [bundle] = Deno.args;
const WORLD = Deno.env.get("WORLD")!, PORT = Number(Deno.env.get("PORT"));
const PROVIDERS = new Set(["api.razorpay.com", "oauth2.googleapis.com", "androidpublisher.googleapis.com", "api.storekit.itunes.apple.com", "api.storekit-sandbox.itunes.apple.com"]);
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: any) => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(href);
  if (u.origin === WORLD) return realFetch(input, init);                                    // the fake Supabase (database + auth)
  if (!PROVIDERS.has(u.host)) throw new TypeError("blocked outbound request to " + u.host);   // anything else would be a real network call
  const r = await realFetch(`${WORLD}/providers/${u.host}${u.pathname}${u.search}`, { method: init?.method ?? "GET", headers: init?.headers, body: init?.body, signal: init?.signal });
  const fake = r.headers.get("x-fake");
  if (fake === "timeout") { await r.body?.cancel(); throw new DOMException("The signal has been aborted", "TimeoutError"); }      // what an expired AbortSignal looks like
  if (fake === "network") { await r.body?.cancel(); throw new TypeError("error sending request"); }
  return r;
}) as typeof fetch;
const serve = Deno.serve.bind(Deno);
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (handler: any) => serve({ port: PORT, hostname: "127.0.0.1", onListen: () => console.log("LISTENING") }, handler);
await import("file://" + bundle);
