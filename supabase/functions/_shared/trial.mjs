// 15-minute trial accounting. Pure and server-side: every function takes the stored row, the SERVER clock and a session id,
// and returns the new row. The client never says how many seconds passed; the server measures the gap between its own heartbeats.
// A heartbeat is credited at most MAX_CREDIT seconds, so a tab that goes silent (closed laptop, dead network) cannot burn time and
// a forged "I used 1 second" or "I used 9999 seconds" message cannot change the balance.

export const MAX_CREDIT = 45;          // seconds credited for one gap between two heartbeats (the page beats every 15 s)
export const HEARTBEAT_EVERY = 15;     // seconds, for the page

const t = (now) => (now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now));
const iso = (n) => new Date(n).toISOString();
const clone = (r) => ({ ...r });
const credit = (row, now, limit) => {
  const last = row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : t(now);
  const gap = Math.max(0, Math.floor((t(now) - last) / 1000));      // a clock that went backwards credits nothing
  const add = Math.min(gap, MAX_CREDIT);
  const used = Math.min(limit, (row.seconds_used | 0) + add);
  return { add, used };
};

export const newRow = (userId, seed = 0) => ({ user_id: userId, trial_status: "not_started", trial_started_at: null, seconds_used: Math.max(0, seed | 0), active_session_id: null, last_heartbeat_at: null, version: 0 });

/** First interaction on Home. Safe to call twice. Refuses accounts that already have beta or a subscription (checked by the caller). */
export function startTrial(row, { now, sessionId, limit, userId, ledgerSeconds = 0 }) {
  if (!sessionId || typeof sessionId !== "string" || sessionId.length > 80) return { error: "bad_session" };
  let r = row ? clone(row) : newRow(userId, ledgerSeconds);
  r.seconds_used = Math.max(r.seconds_used | 0, ledgerSeconds | 0);
  if (r.trial_status === "expired" || r.seconds_used >= limit) { r.trial_status = "expired"; r.seconds_used = Math.min(r.seconds_used, limit); r.active_session_id = null; return { error: "expired", row: r, changed: !row || row.trial_status !== "expired" }; }
  if (r.trial_status === "running" && r.active_session_id) {          // another session was running: close its slice, then take over
    const { used } = credit(r, now, limit); r.seconds_used = used;
    if (used >= limit) { r.trial_status = "expired"; r.active_session_id = null; r.last_heartbeat_at = iso(t(now)); return { error: "expired", row: r, changed: true }; }
  }
  const takeover = r.trial_status === "running" && r.active_session_id && r.active_session_id !== sessionId;
  r.trial_status = "running"; r.active_session_id = sessionId; r.last_heartbeat_at = iso(t(now));
  if (!r.trial_started_at) r.trial_started_at = iso(t(now));
  return { row: r, changed: true, takeover, already: !!row && row.trial_status === "running" && row.active_session_id === sessionId };
}

/** One beat from the running session. */
export function heartbeat(row, { now, sessionId, limit }) {
  if (!row) return { error: "no_trial" };
  if (row.trial_status === "expired") return { error: "expired", row };
  if (row.trial_status !== "running") return { error: "not_running", row };
  if (!sessionId || row.active_session_id !== sessionId) return { error: "session_superseded", row };
  const { add, used } = credit(row, now, limit), r = clone(row);
  r.seconds_used = used; r.last_heartbeat_at = iso(t(now));
  if (used >= limit) { r.trial_status = "expired"; r.active_session_id = null; return { row: r, credited: add, error: undefined, expired: true, changed: true }; }
  return { row: r, credited: add, changed: true };
}

/** Backgrounded, signed out or closed. Credits the last slice, then stops the clock. Safe to repeat; a stale session cannot pause a newer one. */
export function pauseTrial(row, { now, sessionId, limit }) {
  if (!row) return { ok: true, ignored: true };
  if (row.trial_status !== "running") return { ok: true, ignored: true, row };
  if (!sessionId || row.active_session_id !== sessionId) return { ok: true, ignored: true, row };
  const { add, used } = credit(row, now, limit), r = clone(row);
  r.seconds_used = used; r.last_heartbeat_at = iso(t(now)); r.active_session_id = null;
  r.trial_status = used >= limit ? "expired" : "paused";
  return { ok: true, row: r, credited: add, changed: true };
}

export const LIVE_WITHIN = 60;   // seconds: a trial is "live" when its running session has beaten within this long

/** Is this trial being used right now? Running, not out of time, and the running session's last beat is recent. Used before handing out premium file links,
    so a trial that was started and then left silent (or paused) cannot keep collecting links. */
export function trialLive(row, { now, limit }) {
  if (!row || row.trial_status !== "running" || !row.active_session_id || !row.last_heartbeat_at) return false;
  if ((row.seconds_used | 0) >= limit) return false;
  const age = (t(now) - Date.parse(row.last_heartbeat_at)) / 1000;
  return age >= -2 && age <= LIVE_WITHIN;
}
