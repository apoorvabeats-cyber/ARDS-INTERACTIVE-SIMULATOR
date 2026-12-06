// Edge Function: admin-access. Administrators only (verified email listed in ADMIN_EMAILS). Everything the dashboard needs.
// Actions: dashboard | get_config | set_config | list_users | set_beta | set_selected | transactions
//          payment_inspect | reconcile_list | payment_reconcile | entitlement_recalc | payment_revoke | dispute_refresh | mandate_cleanup
//          mandate_reconcile | floor_void | migration_report | mandate_report | mandate_verify | mandate_cancel | mandate_resolve | audit_recent | store_report | store_recheck
// The payment actions are narrow on purpose: none can grant access that no verified payment supports, none revokes more than the provider has actually returned,
// and every one needs a written reason and records the administrator, the time, the payment and the account (access_audit_log).
// There is no refund button: refunds are not offered, and a reversal the provider makes is recorded from the provider's own data.
// Beta shutdown only changes ccu_config. It never deletes or rewrites a doctor's approval record.
// Deploy: supabase functions deploy admin-access --no-verify-jwt
import { serve, json, db, audit, UUID } from "../_shared/server.ts";
import { adminReconcilePayment, adminRevokePayment, adminRecalc, adminRefreshDispute, cleanupMandates, adminVoidFloor, adminReconcileMandates, adminMandateReport, adminMandateAction, adminAuditRecent } from "../_shared/payflow.mjs";
import { recheckStoreOrders, alertOverduePending } from "../_shared/storeflow.mjs";
import { storeDeps } from "../_shared/storeio.ts";
import { payDeps, rpc } from "../_shared/payio.ts";

const PAY = /^pay_[A-Za-z0-9]{6,40}$/, DISP = /^disp_[A-Za-z0-9]{6,40}$/;

const MODES = ["open", "selected", "closed"];
const STATUSES = ["pending", "approved", "rejected"];
const isoIn = (v: unknown) => { if (v === null || v === "") return null; const t = Date.parse(String(v)); return Number.isFinite(t) ? new Date(t).toISOString() : undefined; };
const count = async (q: any) => { const { count: n, error } = await q; if (error) throw new Error("db_read_failed"); return n ?? 0; };

serve(async ({ req, caller, body }) => {
  const d = db!, a = String(body.action ?? "");

  if (a === "get_config") { const { data } = await d.from("ccu_config").select("*").eq("id", 1).maybeSingle(); return json(req, { config: data }); }

  if (a === "set_config") {
    const p = body.config ?? {}, up: Record<string, unknown> = { updated_by: caller.email }, bad = (f: string) => json(req, { error: "bad_value", field: f }, 400);
    if ("beta_program_active" in p) { if (typeof p.beta_program_active !== "boolean") return bad("beta_program_active"); up.beta_program_active = p.beta_program_active; }
    if ("beta_access_mode" in p) { if (!MODES.includes(p.beta_access_mode)) return bad("beta_access_mode"); up.beta_access_mode = p.beta_access_mode; }
    for (const f of ["beta_start_date", "beta_end_date", "beta_shutdown_effective_at"]) if (f in p) { const v = isoIn(p[f]); if (v === undefined) return bad(f); up[f] = v; }
    if ("beta_shutdown_message" in p) { const m = p.beta_shutdown_message; if (m !== null && (typeof m !== "string" || m.length > 1000)) return bad("beta_shutdown_message"); up.beta_shutdown_message = m; }
    // The price is tied to the provider's plan through a plan VERSION (ccu_plan_versions). It cannot be edited here, so it can never drift from what subscribers are billed.
    if ("plan_price_paise" in p) return json(req, { error: "price_is_plan_versioned" }, 409);
    if (Object.keys(up).length === 1) return json(req, { error: "nothing_to_change" }, 400);
    const { data, error } = await d.from("ccu_config").update(up).eq("id", 1).select("*").maybeSingle();
    if (error) return json(req, { error: "db_error" }, 500);
    await audit(caller.email, "config_set", "ccu_config", { ...up, admin_id: caller.id });
    return json(req, { config: data });
  }

  if (a === "list_users") {
    const [b, t, s] = await Promise.all([
      d.from("beta_access").select("user_id,email,access_status,beta_selected,created_at").order("created_at", { ascending: false }).limit(1000),
      d.from("user_trials").select("user_id,trial_status,seconds_used,last_heartbeat_at"),
      d.from("user_subscriptions").select("user_id,platform,subscription_status,expiry_date,auto_renew_status,mandate_status"),
    ]);
    if (b.error || t.error || s.error) return json(req, { error: "db_error" }, 500);
    return json(req, { users: b.data, trials: t.data, subscriptions: s.data, me: caller.email });
  }

  if (a === "set_beta" || a === "set_selected") {
    const id = String(body.user_id ?? "");
    if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    if (id === caller.id) return json(req, { error: "cannot_change_own_access" }, 403);       // self-approval protection: another administrator, or SQL, must do it
    const patch = a === "set_beta" ? (STATUSES.includes(String(body.status)) ? { access_status: String(body.status) } : null) : (typeof body.selected === "boolean" ? { beta_selected: body.selected } : null);
    if (!patch) return json(req, { error: "bad_request" }, 400);
    const { data, error } = await d.from("beta_access").update(patch).eq("user_id", id).select("user_id,email,access_status,beta_selected,created_at").maybeSingle();
    if (error) return json(req, { error: "db_error" }, 500);
    if (!data) return json(req, { error: "not_found" }, 404);
    await audit(caller.email, a, data.user_id, { ...patch, admin_id: caller.id, target_user_id: data.user_id });        // the record names both ACCOUNTS by id; the administrator's address stays only as the audit "actor"
    return json(req, { user: data });
  }

  if (a === "dashboard") {
    const now = new Date().toISOString();
    const [cfg, approved, selected, pending, trialsRun, trialsPaused, trialsDone, trialsAll, subsActive, subsExpired, cancelled, upcoming, refunded, pay] = await Promise.all([
      d.from("ccu_config").select("*").eq("id", 1).maybeSingle(),
      count(d.from("beta_access").select("user_id", { count: "exact", head: true }).eq("access_status", "approved")),
      count(d.from("beta_access").select("user_id", { count: "exact", head: true }).eq("access_status", "approved").eq("beta_selected", true)),
      count(d.from("beta_access").select("user_id", { count: "exact", head: true }).eq("access_status", "pending")),
      count(d.from("user_trials").select("user_id", { count: "exact", head: true }).eq("trial_status", "running")),
      count(d.from("user_trials").select("user_id", { count: "exact", head: true }).eq("trial_status", "paused")),
      count(d.from("user_trials").select("user_id", { count: "exact", head: true }).eq("trial_status", "expired")),
      d.from("user_trials").select("user_id,trial_status,seconds_used,last_heartbeat_at").order("updated_at", { ascending: false }).limit(200),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).eq("verification_status", "verified").in("subscription_status", ["active", "in_grace"]).gt("expiry_date", now)),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).in("subscription_status", ["expired"])),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).eq("mandate_status", "cancelled")),
      d.from("user_subscriptions").select("platform,expiry_date,mandate_status").eq("auto_renew_status", true).gt("expiry_date", now).order("expiry_date", { ascending: true }).limit(50),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).in("subscription_status", ["refunded", "revoked"])),
      d.from("payment_transactions").select("payment_status,amount_paise,refunded_paise").eq("environment", "Production"),       // commercial revenue: Sandbox, Test and Unverified orders are never counted
    ]);
    const rows = pay.data ?? [], sum = (st: string[]) => rows.filter((r: any) => st.includes(r.payment_status));
    const collected = sum(["captured", "partially_refunded", "refunded"]).reduce((n: number, r: any) => n + r.amount_paise - r.refunded_paise, 0);
    // beta entitlement count follows the same rule as the resolver
    const un: any = await rpc("ccu_unapplied");
    const betaLive = !!cfg.data && cfg.data.beta_program_active && cfg.data.beta_access_mode !== "closed";
    const entitledNow = betaLive ? (cfg.data.beta_access_mode === "selected" ? selected : approved) : 0;
    return json(req, {
      config: cfg.data,
      beta: { approved, selected, pending, entitledNow, programActive: !!cfg.data?.beta_program_active, mode: cfg.data?.beta_access_mode, closure: cfg.data?.beta_shutdown_effective_at ?? cfg.data?.beta_end_date ?? null },
      trials: { running: trialsRun, paused: trialsPaused, expired: trialsDone, recent: (trialsAll.data ?? []).slice(0, 50).map((t: any) => ({ ...t, remaining_seconds: Math.max(0, (cfg.data?.trial_seconds ?? 900) - t.seconds_used) })) },
      subscriptions: { active: subsActive, expired: subsExpired, cancelledAutoRenewals: cancelled, upcomingRenewals: upcoming.data ?? [], refundedOrRevoked: refunded },
      payments: { revenuePaise: collected, successful: sum(["captured", "partially_refunded", "refunded"]).length, failed: sum(["failed"]).length, pending: sum(["created", "pending", "authorized"]).length, refunds: rows.filter((r: any) => r.refunded_paise > 0).length, needsAttention: { unappliedPayments: (un?.payments ?? []).length, waitingReversals: (un?.reversals ?? []).length, openDisputes: (un?.disputes_open ?? []).length } },
    });
  }

  if (a === "transactions") {
    const q = body.query ?? {};
    let s = db!.from("payment_transactions").select("id,user_id,account_ref,gateway,transaction_id,order_id,amount_paise,currency,payment_method,payment_status,plan_id,settlement_status,refunded_paise,failure_reason,created_at,environment").order("created_at", { ascending: false }).limit(200);
    if (typeof q.status === "string" && q.status) s = s.eq("payment_status", q.status);
    if (typeof q.transaction_id === "string" && q.transaction_id) s = s.or("transaction_id.eq." + q.transaction_id.replace(/[^A-Za-z0-9_.-]/g, "") + ",order_id.eq." + q.transaction_id.replace(/[^A-Za-z0-9_.-]/g, ""));
    if (typeof q.user_id === "string" && UUID.test(q.user_id)) s = s.eq("account_ref", q.user_id);
    if (Number.isInteger(q.amount_paise)) s = s.eq("amount_paise", q.amount_paise);
    const from = isoIn(q.from), to = isoIn(q.to); if (from) s = s.gte("created_at", from); if (to) s = s.lte("created_at", to);
    const { data, error } = await s;
    if (error) return json(req, { error: "db_error" }, 500);
    // an email search is resolved to ids here, so the table itself never carries an email
    let rowsOut = data ?? [];
    if (typeof q.email === "string" && q.email.includes("@")) { const { data: u } = await d.from("beta_access").select("user_id").ilike("email", q.email.trim()).limit(5); const ids = new Set((u ?? []).map((x: any) => x.user_id)); rowsOut = rowsOut.filter((r: any) => ids.has(r.account_ref)); }
    return json(req, { transactions: rowsOut });
  }


  // ------------------------------------------------ payment administration (audited; see the header)
  if (a === "reconcile_list") return json(req, { unapplied: await rpc("ccu_unapplied") });

  if (a === "payment_inspect") {
    const id = String(body.payment_id ?? ""); if (!PAY.test(id)) return json(req, { error: "bad_request" }, 400);
    return json(req, await rpc("ccu_admin_inspect_payment", { p_payment_id: id, p_admin: caller.email }));
  }

  if (a === "payment_reconcile" || a === "payment_revoke") {
    const id = String(body.payment_id ?? ""); if (!PAY.test(id)) return json(req, { error: "bad_request" }, 400);
    try {
      const r = a === "payment_reconcile" ? await adminReconcilePayment(payDeps(), { paymentId: id, admin: caller.email, reason: body.reason }) : await adminRevokePayment(payDeps(), { paymentId: id, admin: caller.email, reason: body.reason });
      return json(req, r.body, r.status);
    } catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }

  if (a === "entitlement_recalc") {
    const id = String(body.user_id ?? ""); if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    const r = await adminRecalc(payDeps(), { userId: id, admin: caller.email, reason: body.reason });
    return json(req, r.body, r.status);
  }

  if (a === "dispute_refresh") {
    const id = String(body.dispute_id ?? ""); if (!DISP.test(id)) return json(req, { error: "bad_request" }, 400);
    try { const r = await adminRefreshDispute(payDeps(), { disputeId: id, admin: caller.email, reason: body.reason }); return json(req, r.body, r.status); }
    catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }

  if (a === "mandate_reconcile") {                                                                               // read the provider's status for migrated mandates (read only at the provider)
    const uid = body.user_id == null || body.user_id === "" ? null : String(body.user_id); if (uid && !UUID.test(uid)) return json(req, { error: "bad_request" }, 400);
    try { const r = await adminReconcileMandates(payDeps(), { userId: uid, admin: caller.email, reason: body.reason }); return json(req, r.body, r.status); }
    catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }

  if (a === "floor_void") {                                                                                        // stop preserving a pre-migration paid-through date; written reason required
    const id = String(body.user_id ?? ""); if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    const r = await adminVoidFloor(payDeps(), { userId: id, admin: caller.email, reason: body.reason });
    return json(req, r.body, r.status);
  }

  if (a === "migration_report") {                                                                                  // before/after for every account the migration touched (read only)
    const { data, error } = await db!.from("ccu_migration_report").select("*").limit(1000);
    if (error) throw new Error("db_read_failed");
    return json(req, { report: data });
  }

  if (a === "mandate_report") { const r = await adminMandateReport(payDeps()); return json(req, r.body, r.status); }                      // unverified mandates: account, reference, our status, the provider's status (read only)
  if (a === "mandate_verify" || a === "mandate_cancel" || a === "mandate_resolve") {                                  // one mandate, one action, a written reason; the administrator and the provider's answer are recorded
    const action = a === "mandate_verify" ? "verify" : a === "mandate_cancel" ? "cancel" : "resolve_not_found";
    try { const r = await adminMandateAction(payDeps(), { ref: String(body.provider_ref ?? ""), action, admin: caller.email, reason: body.reason }); return json(req, r.body, r.status); }
    catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }
  if (a === "audit_recent") { const r = await adminAuditRecent(payDeps()); return json(req, r.body, r.status); }
  if (a === "store_report") {                                                                                         // store orders without a verified price, and Google notices still waiting for their purchase
    const sd = storeDeps(); const report = await sd.rpc("ccu_store_report", {}); await alertOverduePending(sd);
    return json(req, { report });
  }
  if (a === "store_recheck") {                                                                                        // ask Google again for orders recorded without a verified price (read only at Google)
    if (typeof body.reason !== "string" || body.reason.trim().length < 10) return json(req, { error: "reason_required" }, 400);
    const r = await recheckStoreOrders(storeDeps(), { actor: caller.email }); await audit(caller.email, "admin_store_recheck", null, { reason: body.reason.trim().slice(0, 300), ...r });
    return json(req, { ok: true, ...r });
  }

  if (a === "mandate_cleanup") { const out = await cleanupMandates(payDeps()); await audit(caller.email, "admin_mandate_cleanup", null, { count: out.length }); return json(req, { results: out }); }


  return json(req, { error: "unknown_action" }, 400);
}, { admin: true });
