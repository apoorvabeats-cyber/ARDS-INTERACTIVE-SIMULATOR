// Generates supabase/STAGING-TEST-MATRIX.md and supabase/staging-test-matrix.csv from staging-matrix-data.mjs.  node scripts/build-staging-matrix.mjs [--check]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GROUPS, ALL } from './staging-matrix-data.mjs';
const OUT = fileURLToPath(new URL('../supabase/', import.meta.url));
const ev = (l) => l ? l.map((x) => '`' + x + '`').join('; ') : 'none (needs the real system)';
const localStatus = (r) => r.local ? 'Local automated evidence: PASS' : 'No local automated test';
let md = `# Staging test matrix (generated: do not edit; edit scripts/staging-matrix-data.mjs)

Companion to \`STAGING-GUIDE.md\`. **Nothing in this matrix has been run against a staging project or a provider sandbox.** Every scenario's staging status is **NOT RUN**. "Local automated evidence" names automated tests that pass today against fakes and a test PostgreSQL; they show the code does what the plan expects, not that Razorpay, Google, Apple or Supabase behave that way.

Run the safety gates first (\`node tests/sandbox/staging-gates.mjs\`); stop at the first doubt. Never run a scenario against production, and never use a real customer's account.

Fields per scenario: **Preconditions**, **Action**, **Backend result**, **Entitlement**, **Audit event**, **User-facing result**, **Local evidence**, **Real provider needed**, **Status**. Statuses: \`NOT RUN\` -> \`PASS\` / \`FAIL\` (fill in when run; record the date, the staging commit and who ran it).

Totals: ${ALL.length} scenarios; ${ALL.filter((r) => r.local).length} have local automated evidence; ${ALL.filter((r) => !r.local).length} need the real system for any evidence.
`;
for (const g of GROUPS) {
  md += `\n## ${g.key}. ${g.name}\n`;
  for (const r of g.rows) md += `\n### ${r.id}. ${r.title}\n- **Preconditions:** ${r.pre}\n- **Action:** ${r.action}\n- **Backend result:** ${r.backend}\n- **Entitlement:** ${r.ent}\n- **Audit event:** ${r.audit}\n- **User-facing result:** ${r.ui}\n- **Local evidence:** ${localStatus(r)}${r.local ? ' (' + ev(r.local) + ')' : ''}\n- **Real provider needed:** ${r.real}\n- **Status:** NOT RUN\n`;
}
const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const csv = ['id,group,title,preconditions,action,backend_result,entitlement,audit_event,user_facing_result,local_evidence,real_provider_needed,status', ...ALL.map((r) => [r.id, r.groupName, r.title, r.pre, r.action, r.backend, r.ent, r.audit, r.ui, r.local ? r.local.join('; ') : 'none', r.real, 'NOT RUN'].map(q).join(','))].join('\n') + '\n';
if (process.argv.includes('--check')) {
  const same = existsSync(OUT + 'STAGING-TEST-MATRIX.md') && readFileSync(OUT + 'STAGING-TEST-MATRIX.md', 'utf8') === md && readFileSync(OUT + 'staging-test-matrix.csv', 'utf8') === csv;
  console.log(same ? 'up to date: ' + ALL.length + ' scenarios' : 'OUT OF DATE: run node scripts/build-staging-matrix.mjs'); process.exit(same ? 0 : 1);
}
writeFileSync(OUT + 'STAGING-TEST-MATRIX.md', md); writeFileSync(OUT + 'staging-test-matrix.csv', csv); console.log('wrote ' + ALL.length + ' scenarios');
