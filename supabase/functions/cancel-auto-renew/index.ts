// Edge Function: cancel-auto-renew. Stops FUTURE charges for a website subscription. Access continues until the paid expiry date.
// Store subscriptions (Google Play, App Store) are cancelled in the store; this function says so rather than pretending.
import { serve, json, db, audit } from "../_shared/server.ts";
import { razorpay, applyToSub, notify } from "../_shared/payio.ts";

serve(async ({ req, caller }) => {
  const { data: subs } = await db!.from("user_subscriptions").select("*").eq("user_id", caller.id);
  const web = (subs ?? []).find((s: any) => s.platform === "web" && s.auto_renew_status && s.mandate_status === "active");
  if (!web) { const store = (subs ?? []).find((s: any) => s.platform !== "web" && s.auto_renew_status); return json(req, store ? { error: "cancel_in_store", platform: store.platform } : { error: "no_auto_renew" }, 409); }
  if (!String(web.purchase_reference).startsWith("sub_")) return json(req, { error: "no_auto_renew" }, 409);
  const r = await razorpay("/subscriptions/" + encodeURIComponent(web.purchase_reference) + "/cancel", "POST", { cancel_at_cycle_end: 1 });
  if (!r.ok) return json(req, { error: "gateway_error" }, 502);
  const { sub } = await applyToSub(caller.id, "web", web.purchase_reference, { type: "cancelled" });
  await audit(caller.email, "auto_renew_cancelled", web.purchase_reference);
  await notify(caller.id, "cancelled", { expiry: sub?.expiry_date });
  return json(req, { ok: true, accessUntil: sub?.expiry_date ?? null });
});
