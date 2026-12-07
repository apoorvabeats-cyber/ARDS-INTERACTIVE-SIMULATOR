// The wording and versions that auto-renewal consent is recorded against. Pure; shared by the server and the tests.
// The screen shows CONSENT_TEXT; the server stores CONSENT_VERSION plus a SHA-256 fingerprint of this exact text with every consent,
// so the wording a person agreed to can always be shown later even if the screen text changes.
export const TERMS_VERSION = "2026-12-06";
export const CONSENT_VERSION = "autorenew-2026-12-06";
export const CONSENT_TEXT = "I authorise automatic monthly charges of ₹580 until I turn auto-renewal off.";

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
