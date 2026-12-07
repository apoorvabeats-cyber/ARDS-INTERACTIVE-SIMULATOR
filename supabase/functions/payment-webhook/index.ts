// Edge Function: payment-webhook. Razorpay calls this. There is no user token; the caller is authenticated by an HMAC-SHA256 signature of the
// RAW request body made with RAZORPAY_WEBHOOK_SECRET. Every delivery is recorded once in payment_events, so a repeated delivery changes nothing.
// A webhook only prompts a re-read: the payment, refund or dispute is fetched from Razorpay again and checked before anything changes.
// All the logic is in _shared/payflow.mjs (tested in Node against a real PostgreSQL); every state change is one SQL function (supabase/sql/ccu-payment-integrity-migration.sql).
// A failure part-way answers 500, so Razorpay delivers the event again; nothing is lost and nothing is applied twice.
// Deploy: supabase functions deploy payment-webhook --no-verify-jwt   (set this URL in Razorpay > Webhooks, with the events listed in the setup guide)
import { servePublic, env } from "../_shared/server.ts";
import { verifyWebhookSignature, hmacHex } from "../_shared/payments.mjs";
import { processWebhook } from "../_shared/payflow.mjs";
import { GatewayEnvError } from "../_shared/gatewayenv.mjs";
import { payDeps } from "../_shared/payio.ts";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

servePublic(async ({ req, raw }) => {
  const secret = env("RAZORPAY_WEBHOOK_SECRET");
  if (!secret) return reply(503, { error: "not_configured" });
  if (!(await verifyWebhookSignature(raw, req.headers.get("x-razorpay-signature") ?? "", secret))) return reply(401, { error: "bad_signature" });
  let body: any; try { body = JSON.parse(raw); } catch { return reply(400, { error: "bad_json" }); }
  const eventId = req.headers.get("x-razorpay-event-id") || (await hmacHex(secret, raw)).slice(0, 40);
  let r;
  try { r = await processWebhook(payDeps(), { body, eventId }); }          // throws on anything a retry could fix: servePublic answers 500
  catch (e) { if (e instanceof GatewayEnvError) return reply(503, { error: e.code }); throw e; }       // wrong key mode for this database: not acknowledged, nothing applied, Razorpay retries
  return reply(200, { ok: true, duplicate: r.duplicate });
});
