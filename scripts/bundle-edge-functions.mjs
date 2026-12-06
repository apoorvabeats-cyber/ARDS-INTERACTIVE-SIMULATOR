#!/usr/bin/env node
// Builds ONE self-contained file per Edge Function in supabase/functions-bundled/, for pasting into the Supabase dashboard editor
// (Edge Functions > Deploy a new function > Via Editor), which cannot import neighbouring files. Relative imports are inlined in dependency
// order, `export` keywords are dropped, and a duplicate top-level name fails the build instead of silently shadowing something.
// The source of truth stays supabase/functions/<name>/index.ts. Run:  node scripts/bundle-edge-functions.mjs   (add --check to verify only)
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), ".."), SRC = join(ROOT, "supabase/functions"), OUT = join(ROOT, "supabase/functions-bundled");
const CHECK = process.argv.includes("--check");
const IMPORT = /^import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["'];?[ \t]*$/gm;

function inline(file, seen, order) {
  if (seen.has(file)) return; seen.add(file);
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(IMPORT)) if (m[2].startsWith(".")) inline(resolve(dirname(file), m[2]), seen, order);
  order.push(file);
}
function strip(file, externals) {
  let s = readFileSync(file, "utf8");
  s = s.replace(IMPORT, (all, _names, spec) => { if (spec.startsWith(".")) return ""; externals.add(all.trim().replace(/;?$/, ";")); return ""; });
  s = s.replace(/^export\s+(?=(?:async\s+)?(?:const|let|function|class|type|interface)\b)/gm, "");
  if (/^export\s+(?!\s*$)/m.test(s)) throw new Error(file + ": unsupported export form");
  return s.replace(/^\/\/ Deploy:.*$/gm, (l) => l);       // keep header comments as they are
}
const names = (s) => [...s.matchAll(/^(?:async\s+)?(?:const|let|function|class|type)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);

mkdirSync(OUT, { recursive: true });
let bad = 0; const made = [];
for (const dir of readdirSync(SRC)) {
  const entry = join(SRC, dir, "index.ts");
  if (dir.startsWith("_") || !existsSync(entry) || !statSync(entry).isFile()) continue;
  const order = []; inline(entry, new Set(), order);
  if (order.length === 1) continue;                         // already a single file (admin-beta, delete-account): paste it as it is
  const externals = new Set(), seenNames = new Map(); let body = "";
  for (const f of order) {
    const code = strip(f, externals);
    for (const n of names(code)) { if (seenNames.has(n)) { console.error(`NAME CLASH in ${dir}: "${n}" in ${f} and ${seenNames.get(n)}`); bad++; } seenNames.set(n, f); }
    body += `\n// ===== ${f.slice(SRC.length + 1)} =====\n` + code.trim() + "\n";
  }
  const head = `// GENERATED FILE. Do not edit by hand. Source: supabase/functions/${dir}/index.ts plus its shared modules.\n// Rebuild with: node scripts/bundle-edge-functions.mjs\n// Paste this whole file into: Supabase > Edge Functions > Deploy a new function > Via Editor (name it "${dir}"), then turn "Verify JWT" OFF.\n// (The function checks the caller itself. See supabase/README-access.md.)\n`;
  const out = head + [...externals].join("\n") + "\n" + body;
  const dest = join(OUT, dir + ".ts"); made.push(dir + ".ts");
  if (CHECK) { if (!existsSync(dest) || readFileSync(dest, "utf8") !== out) { console.error("OUT OF DATE: " + dest); bad++; } }
  else writeFileSync(dest, out);
}
if (bad) { console.error(bad + " problem(s)"); process.exit(1); }
console.log((CHECK ? "up to date: " : "built: ") + made.length + " functions");
