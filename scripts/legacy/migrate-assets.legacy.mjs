// ============================== RETIRED LEGACY TOOL: DO NOT USE FOR THE PREMIUM MIGRATION ==============================
// Kept only so the history and the original behaviour can be read. It was moved here from scripts/migrate-assets.mjs and refuses to run unless the
// override below is set on purpose. It is NOT compatible with the current design:
//   * it uses the RAW repository path as the storage key, but get-asset-url now signs the CANONICAL key (assetKey in supabase/functions/_shared/assets.mjs),
//     so any path containing an upper-case letter or a space would be uploaded where the server will never look;
//   * it uploads with x-upsert=true from the working tree, so on a case-insensitive checkout one of two files that differ only by case could overwrite the other;
//   * it has no --project-ref safety check, so it can run against whichever project SUPABASE_URL names, including production;
//   * it does not verify SHA-256 against the inventory.
// Use scripts/premium-migrate.mjs (plan, upload, verify) instead. See supabase/PREMIUM-MIGRATION-PLAN.md.
// tests/access/premium-legacy-guard.test.mjs fails if this guard or the retired stub at the old path is removed.
export const LEGACY_OVERRIDE = "CCU_LEGACY_RAW_KEY_UPLOAD";
export const LEGACY_OVERRIDE_VALUE = "I-UNDERSTAND-THIS-IGNORES-CANONICAL-KEYS";
export const legacyAllowed = (env = process.env) => env[LEGACY_OVERRIDE] === LEGACY_OVERRIDE_VALUE;
// ---------------------------------------------------------------------------------------------------------------------------
// Move premium files into the PRIVATE Supabase Storage bucket "ccu-premium".
//   node scripts/migrate-assets.mjs --dir critical-care-universe/universe/videos --ext .mp4            dry run: shows the plan, touches nothing
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/migrate-assets.mjs --dir ... --ext .mp4 --upload
// The object key is the file's path from the repository root, the same string the pages pass to window.ccuAssets.url().
// It uploads, then asks Supabase for a signed link and reads one byte back to prove the upload worked. It never deletes anything:
// the public copies stay public until you remove them from the repository yourself (--print-removal lists the git commands).
// The service key is read from the environment only. It is never written to a file or printed.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const TYPES = { ".mp4": "video/mp4", ".webm": "video/webm", ".glb": "model/gltf-binary", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".json": "application/json", ".pdf": "application/pdf" };
export const BUCKET = "ccu-premium";

export function plan(dir, exts, root = ROOT) {
  const out = [];
  (function walk(d) {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (!exts.length || exts.includes(extname(n.name).toLowerCase())) out.push({ file: p, key: relative(root, p).split(sep).join("/"), size: statSync(p).size, type: TYPES[extname(n.name).toLowerCase()] || "application/octet-stream" });
    }
  })(join(root, dir));
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

async function upload(item, url, key) {
  const enc = item.key.split("/").map(encodeURIComponent).join("/");
  const put = await fetch(`${url}/storage/v1/object/${BUCKET}/${enc}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": item.type, "x-upsert": "true" }, body: readFileSync(item.file) });
  if (!put.ok) throw new Error(`upload ${item.key}: HTTP ${put.status}`);
  const sg = await fetch(`${url}/storage/v1/object/sign/${BUCKET}/${enc}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 60 }) });
  const j = sg.ok ? await sg.json() : null; if (!j || !j.signedURL) throw new Error(`sign ${item.key}: HTTP ${sg.status}`);
  const chk = await fetch(`${url}/storage/v1${j.signedURL.startsWith("/") ? "" : "/"}${j.signedURL}`, { headers: { Range: "bytes=0-0" } });
  if (!(chk.status === 200 || chk.status === 206)) throw new Error(`read-back ${item.key}: HTTP ${chk.status}`);
  const pub = await fetch(`${url}/storage/v1/object/public/${BUCKET}/${enc}`);               // the bucket must NOT be public
  if (pub.ok) throw new Error(`bucket ${BUCKET} is publicly readable: make it private (supabase/sql/ccu-premium-bucket.sql)`);
}

async function main() {
  if (!legacyAllowed()) {
    console.error("REFUSED: scripts/legacy/migrate-assets.legacy.mjs is a retired tool and is not used for the premium migration.\nIt uploads under raw path keys that get-asset-url will not sign, overwrites objects, and has no project safety check.\nUse: node scripts/premium-migrate.mjs --plan   (see supabase/PREMIUM-MIGRATION-PLAN.md)");
    process.exit(2);
  }
  console.error("WARNING: legacy raw-key uploader running by explicit override. Its objects will NOT match the canonical keys the server signs.");
  const a = process.argv.slice(2), arg = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : ""; };
  const dir = arg("--dir"), exts = (arg("--ext") || "").split(",").filter(Boolean).map((e) => e.toLowerCase());
  if (!dir) { console.error("usage: --dir <folder from the repository root> [--ext .mp4,.glb] [--upload] [--print-removal]"); process.exit(2); }
  const items = plan(dir, exts), total = items.reduce((s, i) => s + i.size, 0);
  console.log(`${items.length} file(s), ${(total / 1048576).toFixed(1)} MB, bucket ${BUCKET}`);
  if (a.includes("--print-removal")) { for (const i of items) console.log(`git rm -- "${i.key}"`); return; }
  if (!a.includes("--upload")) { for (const i of items) console.log("would upload", i.key, `(${(i.size / 1048576).toFixed(1)} MB)`); console.log("\nDry run. Add --upload to upload."); return; }
  const url = (process.env.SUPABASE_URL || "").replace(/\/$/, ""), key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) { console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment."); process.exit(2); }
  let ok = 0; for (const i of items) { await upload(i, url, key); ok++; console.log(`uploaded and verified ${i.key}`); }
  console.log(`\n${ok} file(s) are in private storage. The pages use them automatically. The public copies are untouched.`);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
