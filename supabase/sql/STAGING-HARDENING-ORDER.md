# Staging hardening migrations (applied to ccu-staging only, in this order)

Project `ccu-staging` (`thxwbxibircmllyowvzl`). **Not applied to production.** A status line inside an older file (for example "PROPOSAL") predates its application. The files are kept unchanged from the local originals that were applied; **what was verified differs by file (see "Provenance" below)**.
Apply after `ccu-access-migration.sql`, `ccu-payment-integrity-migration.sql` and `ccu-razorpay-environment-isolation.sql`. `tests/db/harness.mjs` applies them in this order (`HARDENING`).

| staging migration | file | finding | SHA-256 |
|---|---|---|---|
| `staging_08_ccu_config_column_privileges` | `ccu-config-column-privileges.sql` | F-B: `ccu_config.updated_by` unreadable by browser roles | `505f289e9f7c250e4ccece8f60ca244227ba0447355111d40056b2fd91d925a7` |
| `staging_09_helper_function_privileges` | `ccu-helper-function-privileges.sql` | F-C: five helper functions executable only by `service_role` | `bf6b00c2ba33d040157a0870813f4fbb2b3d1e1af732cf2311f17f23cdd25944` |
| `staging_10_replay_order_fg` | `ccu-replay-order-fg.sql` | F-G: renewals replayed by provider cycle start when every valid payment has a plausible cycle | `4a0cfd25a4d182787cf248b0d8f70f56bd50448283b6cdc2a25b07a058fee22e` |
| `staging_11_search_path_fix` | `ccu-search-path-fix.sql` | `search_path = pg_catalog, pg_temp` on `ccu_lock_user` and `ccu_add_month` | `a74782c8b0f294504317bff399d7af20ef800731c659364d0289cc96651fcad5` |

Rollbacks (never applied): `ccu-replay-order-fg-rollback.sql` (`d711e0fdecdc5a34852bd3e70a8281716eea80c3681ceea40bce2b820fe731d5`, restores the previous `ccu_replay_web`), `ccu-search-path-fix-rollback.sql` (`864868406b5a253b92f0a985852b29081d05dab560de61736ac4355761b71f4c`, `RESET search_path`). F-B and F-C roll back with the one-line statements in their headers.
Read-only: `ccu-replay-order-fg-impact.sql` (`b404584dd45dfa299dbfd036c3d52a954b8babc4319947c98e5ebea3dd260240`) lists accounts whose expiry F-G would change.

Not included in these four migrations: F-H is application code, not a migration (`invoiceCycle` in `payflow.mjs`, the 18 re-bundled functions, `invoice-cycle-fh.test.mjs`). It is NOT deployed anywhere and NOT verified against real Razorpay payloads, so F-H remains open, the environment-label migration (on hold), and the audit note on `staging_04`..`staging_07`.

## Provenance of the four files (what was and was not verified)
- `ccu-replay-order-fg.sql` (F-G) and `ccu-search-path-fix.sql` (search_path): hashes were checked against the hashes approved for ccu-staging.
- `ccu-config-column-privileges.sql` (F-B) and `ccu-helper-function-privileges.sql` (F-C): **confirmed against staging, read-only, 7 Dec 2026 (IST).** The statement text stored in the `ccu-staging` migration history (`supabase_migrations.schema_migrations`) was hashed and compared with these files:
  - F-B (`staging_08`, version `20261207112213`): stored `505f289e9f7c250e4ccece8f60ca244227ba0447355111d40056b2fd91d925a7`, 1,874 characters, one statement. Identical to the repo file (same hash, same length).
  - F-C (`staging_09`, version `20261207112313`): stored `bf6b00c2ba33d040157a0870813f4fbb2b3d1e1af732cf2311f17f23cdd25944`, 1,885 characters, one statement. Identical to the repo file (same hash, same length).
- Not claimed: F-G and search_path were checked against their approved hashes, not by this stored-statement comparison. This check says nothing about production.
- All tests in this PR are local (embedded PostgreSQL, fake Razorpay). None is staging or real-provider verification.

## F-G is a partial correction
- F-G corrects the replay ordering when **every valid payment of the account has a complete and plausible provider billing cycle**. Otherwise the account is replayed by `captured_at` as before.
- A delayed `payment.captured` event that carries no reliable provider-cycle information can still be misattributed (the server reads the subscription's newest cycle). `FG-3` and `FG-4` in `tests/db/replay-order-fg.test.mjs` demonstrate this residual limitation.
- F-G is therefore **not** a complete solution to out-of-order webhook delivery. F-H (reliable invoice-cycle lookup) remains **open**, deferred until real Razorpay test-mode payloads are captured.
- The strict condition `provider_start <= captured_at` has no clock-skew tolerance: it falls back to the previous behaviour, which is safe but could hide the fix for an account. To be checked against real payloads.
