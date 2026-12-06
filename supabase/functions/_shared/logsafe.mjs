// What may be written to a log. Server only; pure, so it is tested without Deno.
// Logs carry identifiers (internal user ids), actions, results and error CATEGORIES. They never carry an e-mail address, a bearer / authentication token, a purchase token, a signature,
// a payment-provider payload or a key. Anything that is still free text (an error message from a library or the platform) goes through scrubLog first.

/** Text that is about to be logged: e-mail addresses, bearer tokens, purchase tokens inside URLs, token / signature / key query values and long opaque strings are replaced, then it is cut short. */
export function scrubLog(text) {
  return String(text ?? "")
    .replace(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "<email>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/(tokens\/)[^\s/)?:'"]+/gi, "$1<redacted>")
    .replace(/\b(id_token|access_token|refresh_token|token|signature|assertion|key|secret|password)=[^&\s)'"]+/gi, "$1=<redacted>")
    .replace(/[A-Za-z0-9_+=-]{40,}/g, "<redacted>")
    .slice(0, 300);
}

/** An error reduced to a category that is safe to log: the database error CODE (never its message or detail, which can quote the row, for example an e-mail address) or a fixed word. */
export function errorCategory(e) {
  const code = e && typeof e === "object" ? String(e.code ?? "") : "";
  if (/^[0-9A-Z]{5}$/.test(code)) return "db:" + code;                       // a Postgres SQLSTATE
  if (/^PGRST\d{3}$/.test(code)) return "api:" + code;
  return "error";
}
