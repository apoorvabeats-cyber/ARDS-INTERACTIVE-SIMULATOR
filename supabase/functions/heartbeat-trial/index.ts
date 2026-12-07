// Edge Function: heartbeat-trial. Body: { session_id }. The server clock decides how much time passes; the page never reports seconds.
// Paid and beta accounts are answered with applicable:false and nothing is read or written for them.
import { serve, json } from "../_shared/server.ts";
import { runTrial } from "../_shared/trialio.ts";
serve(async ({ req, caller, body }) => {
  const sid = typeof body.session_id === "string" ? body.session_id : "";
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(sid)) return json(req, { ok: false, error: "bad_session" }, 400);
  const r = await runTrial(caller, "beat", sid);
  return json(req, r.body, r.status);
});
