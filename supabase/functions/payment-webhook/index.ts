// Edge Function: payment-webhook. Razorpay calls this. There is no user token; the caller is authenticated by an HMAC-SHA256 signature of the
// RAW request body made with RAZORPAY_WEBHOOK_SECRET. Every delivery is recorded once in payment_events, so a repeated delivery changes nothing.
// A webhook only prompts a re-read: the payment is fetched from Razorpay again and checked before access changes.
// Deploy: supabase functions deploy payment-webhook --no-verify-jwt   (set this URL in Razorpay > Webhooks, with the events listed in the setup guide)
import { servePublic, db, env, audit } from "../_shared/server.ts";
import { verifyWebhookSignature, normaliseRazorpay, checkPayment, maskMethod, hmacHex } from "../_shared/payments.mjs";
import { razorpay, settleCapture, applyToSub, loadCfg, notify } from "../_shared/payio.ts";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

servePublic(async ({ req, raw }) => {
  const secret = env("RAZORPAY_WEBHOOK_SECRET");
  if (!secret) return reply(503, { error: "not_configured" });
  if (!(await verifyWebhookSignature(raw, req.headers.get("x-razorpay-signature") ?? "", secret))) return reply(401, { error: "bad_signature" });
  let body: any; try { body = JSON.parse(raw); } catch { return reply(400, { error: "bad_json" }); }

  const eventId = req.headers.get("x-razorpay-event-id") || (await hmacHex(secret, raw)).slice(0, 40);
  const key = "razorpay:" + eventId;
  const { error: insErr } = await db!.from("payment_events").insert({ event_key: key, gateway: "razorpay", event_type: String(body.event ?? "").slice(0, 80) });
  if (insErr) {                                                                   // seen before: skip if it finished, retry if it did not
    const { data: prev } = await db!.from("payment_events").select("processed_at").eq("event_key", key).maybeSingle();
    if (prev?.processed_at) return reply(200, { ok: true, duplicate: true });
  }
  const cfg = await loadCfg();
  const outcomes: string[] = [];
  for (const ev of normaliseRazorpay(body) as any[]) {
    // who does this belong to? Our own record of the order or subscription we created, never a field the payer could set.
    const ref = ev.subscriptionRef || ev.orderId || ev.purchaseReference || null;
    let userId: string | null = null, expectedAmount = cfg.pricePaise, orderRow: any = null;
    if (ref) { const { data } = await db!.from("payment_transactions").select("user_id,amount_paise,order_id").eq("gateway", "razorpay").eq("order_id", ref).order("created_at").limit(1).maybeSingle(); if (data) { orderRow = data; userId = data.user_id; expectedAmount = data.amount_paise; } }
    if (!userId && ev.paymentId) { const { data } = await db!.from("payment_transactions").select("user_id").eq("gateway", "razorpay").eq("transaction_id", ev.paymentId).maybeSingle(); if (data) userId = data.user_id; }
    if (!userId && ev.userId && /^[0-9a-f-]{36}$/i.test(ev.userId)) {              // subscription renewal charges: the subscription's own notes, set by create-payment-order
      const { data } = await db!.from("user_subscriptions").select("user_id").eq("user_id", ev.userId).eq("platform", "web").maybeSingle(); if (data) userId = data.user_id;
    }
    if (!userId) { outcomes.push(ev.type + ":unknown_owner"); continue; }

    if (ev.type === "payment_captured") {
      const p = await razorpay("/payments/" + ev.paymentId);
      if (!p.ok) throw new Error("gateway_read_failed");                           // 500 so Razorpay retries
      const isSub = !!ev.subscriptionRef;
      const chk = checkPayment({ payment: p.data, expected: { amountPaise: isSub ? cfg.pricePaise : expectedAmount, currency: "INR", orderId: isSub ? undefined : orderRow?.order_id } });
      if (!chk.ok) { await audit("gateway:razorpay", "payment_rejected", ev.paymentId, { code: chk.code }); outcomes.push("payment_rejected:" + chk.code); continue; }
      const r = await settleCapture({ userId, gateway: "razorpay", paymentId: ev.paymentId, orderId: ev.orderId || ev.subscriptionRef, amountPaise: p.data.amount, method: maskMethod(p.data), autoRenew: isSub ? true : undefined, actor: "gateway:razorpay" });
      outcomes.push(r.duplicate ? "duplicate_payment" : "applied");
    } else if (ev.type === "payment_failed") {
      await db!.from("payment_transactions").update({ payment_status: "failed", failure_reason: String(ev.reason ?? "").slice(0, 200) || null }).eq("gateway", "razorpay").eq("order_id", ev.orderId ?? "-").is("transaction_id", null).in("payment_status", ["created", "pending", "authorized"]);
      await notify(userId, "failed"); outcomes.push("failed_recorded");
    } else if (ev.type === "refunded") {
      const p = await razorpay("/payments/" + ev.paymentId); if (!p.ok) throw new Error("gateway_read_failed");
      const refunded = Math.min(p.data.amount_refunded ?? ev.amount ?? 0, p.data.amount);     // absolute figure from the gateway: refund.created and refund.processed can both arrive
      const full = refunded >= p.data.amount;
      await db!.from("payment_transactions").update({ refunded_paise: refunded, payment_status: full ? "refunded" : "partially_refunded" }).eq("gateway", "razorpay").eq("transaction_id", ev.paymentId);
      if (full) await applyToSub(userId, "web", ev.purchaseReference ?? "", { type: "refunded" });
      await notify(userId, "reversal", { amountPaise: refunded }); await audit("gateway:razorpay", "reversal_recorded", ev.paymentId, { refunded_paise: refunded }); outcomes.push(full ? "refunded" : "partially_refunded");
    } else {
      const r = await applyToSub(userId, "web", ev.purchaseReference ?? "", ev);
      if (ev.type === "cancelled") await notify(userId, "cancelled", { expiry: r.sub?.expiry_date });
      if (ev.type === "renewal_failed") await notify(userId, "renewal_failed", { expiry: r.sub?.grace_until ?? r.sub?.expiry_date });
      if (ev.type === "expired") await notify(userId, "expiry");
      outcomes.push(ev.type);
    }
  }
  await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome: outcomes.join(",").slice(0, 200) || "ignored" }).eq("event_key", key);
  return reply(200, { ok: true });
});
