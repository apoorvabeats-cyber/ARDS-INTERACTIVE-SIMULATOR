// RETIRED. This command used to upload premium files with raw path keys. It does nothing now and exits with an error so no script, workflow or habit can use it by accident.
// The premium migration is scripts/premium-migrate.mjs (plan, upload, verify; canonical keys; --project-ref safety). See supabase/PREMIUM-MIGRATION-PLAN.md.
// The original code is kept, guarded, at scripts/legacy/migrate-assets.legacy.mjs (git history is preserved with git mv).
console.error("RETIRED: scripts/migrate-assets.mjs no longer exists as a tool.\nUse: node scripts/premium-migrate.mjs --plan   (see supabase/PREMIUM-MIGRATION-PLAN.md)");
process.exit(2);
