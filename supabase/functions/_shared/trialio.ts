// Reads the trial row, applies one pure step from trial.mjs, and writes it back with a compare-and-swap on `version`,
// so two tabs or two phones can never credit the same seconds twice. Server only.
import { db, snapshot, emailHash, type Caller } from "./server.ts";
import { startTrial, heartbeat, pauseTrial } from "./trial.mjs";
import { resolveEntitlement } from "./entitlement.mjs";

const COLS = "user_id,trial_status,trial_started_at,seconds_used,active_session_id,last_heartbeat_at,version";
const view = (ent: any) => ({ access: ent.access, subscriptionRequired: ent.subscriptionRequired, reason: ent.reason, trial: ent.trial, plan: ent.plan, paid: ent.paid, beta: ent.beta, serverTime: new Date().toISOString() });

export async function runTrial(c: Caller, action: "start" | "beat" | "pause", sessionId: string) {
  const d = db!;
  for (let attempt = 0; attempt < 4; attempt++) {
    const snap = await snapshot(c);
    const ent = snap.entitlement;
    // Paid and beta accounts never touch the trial: nothing is read as a start, a beat or a pause.
    if (ent.access === "paid" || ent.access === "beta") return { status: 200, body: { ok: true, applicable: false, ...view(ent) } };
    if (ent.reason === "beta_ended") return { status: 403, body: { ok: false, error: "not_eligible", ...view(ent) } };
    const limit = snap.config.trialSeconds, ledger = snap.input.ledgerSeconds, row = snap.trialRow as any, now = Date.now();
    let r: any;
    if (action === "start") r = startTrial(row, { now, sessionId, limit, userId: c.id, ledgerSeconds: ledger });
    else if (action === "beat") r = heartbeat(row, { now, sessionId, limit });
    else r = pauseTrial(row, { now, sessionId, limit });
    if (!r.row || r.ignored || (r.error && r.error !== "expired" && !r.changed)) {
      const err = r.error ?? null;
      return { status: err ? (err === "no_trial" || err === "bad_session" ? 400 : 409) : 200, body: { ok: !err, error: err, ...view(ent) } };
    }
    const next = { ...r.row, version: (row?.version ?? -1) + 1 };
    let wrote = false;
    if (row) {
      const { data, error } = await d.from("user_trials").update({ trial_status: next.trial_status, trial_started_at: next.trial_started_at, seconds_used: next.seconds_used, active_session_id: next.active_session_id, last_heartbeat_at: next.last_heartbeat_at, version: next.version }).eq("user_id", c.id).eq("version", row.version).select(COLS);
      if (error) throw new Error("db_write_failed"); wrote = (data?.length ?? 0) === 1;
    } else {
      const { error } = await d.from("user_trials").insert({ user_id: c.id, trial_status: next.trial_status, trial_started_at: next.trial_started_at, seconds_used: next.seconds_used, active_session_id: next.active_session_id, last_heartbeat_at: next.last_heartbeat_at, version: 0 });
      wrote = !error;                                  // a duplicate key means another tab won the race: read again and retry
    }
    if (!wrote) continue;
    await d.from("trial_email_ledger").upsert({ email_hash: await emailHash(c.email), seconds_used: next.seconds_used }, { onConflict: "email_hash" });
    const after = resolveEntitlement({ ...snap.input, now: Date.now(), trial: next, ledgerSeconds: Math.max(ledger, next.seconds_used) });
    return { status: 200, body: { ok: !r.error || r.error === "expired", error: r.error ?? null, takeover: !!r.takeover, credited: r.credited ?? 0, ...view(after) } };
  }
  return { status: 409, body: { ok: false, error: "busy_try_again" } };
}
