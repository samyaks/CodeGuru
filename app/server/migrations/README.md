# Migrations

Plain SQL files applied in alphabetical order against the Supabase Postgres
instance pointed to by `DATABASE_URL_DIRECT`.

Run: `npm run migrate --prefix app`

Re-run an already-applied migration (for local dev): `npm run migrate:force --prefix app`.

## Requirements

- **`DATABASE_URL_DIRECT` is required** — it must point at the Supabase direct
  connection URL, i.e. port 5432 with hostname `db.<project_ref>.supabase.co`.
  Pooler URLs (`*.pooler.supabase.com`) will be rejected with a clear error
  because pgbouncer's transaction-pooling mode silently breaks
  `pg_advisory_lock`, which the runner uses to prevent concurrent migrations.
  There is no fallback to `DATABASE_URL` (which in this project's `.env.example`
  is deliberately a pooler URL for the running server).

- **Migrations MUST be idempotent.** All DDL should be wrapped in
  `CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP ... IF EXISTS`,
  or a PL/pgSQL `DO $$ ... END $$` block that guards against re-application
  (check `information_schema.columns` / `pg_constraint` / etc. before the
  ALTER). Each file runs inside its own transaction; a non-idempotent migration
  will fail loudly on re-run under `migrate:force` — and that's the only way
  we ever fix up a prod schema, so treat every migration as if it will run
  twice.

- **Filename convention:** `NNN_description.sql` with a 3-digit zero-padded
  prefix (e.g. `003_add_widgets.sql`). The runner sorts lexicographically, so
  zero-padding is what keeps `010` after `009`.

## Authoring

Write plain SQL — **no `BEGIN/COMMIT`**. The runner wraps each file in a
transaction and records it in the `schema_migrations` table. Prefer idempotent
DDL as described above. If you need DO blocks or Postgres-specific features
(`jsonb_typeof`, `pg_constraint` lookups, etc.), that's fine — we target
Postgres, not ANSI SQL.

### New tables must turn on row-level security

Supabase serves the `public` schema over its Data API to anyone holding the
(public) anon key. The server reaches tables only through `pg` as their owner,
which RLS does not restrict, so every new table must end its migration with:

```sql
ALTER TABLE <name> ENABLE ROW LEVEL SECURITY;
```

`server/lib/migrations-rls.test.js` fails CI when a created table is missing
this. Since `038`, tables created by the migration role are no longer granted
to `anon` / `authenticated` by default, so no `REVOKE` is needed. Don't
`FORCE` RLS: that would apply it to the owner and cut the server off.

Supabase lists these tables under the INFO-level `rls_enabled_no_policy`
note. That is expected: nothing reads them through the Data API.

## Applied migrations

- `001_initial.sql` — port of the original SQLite schema.
- `002_capture_layer.sql` — 4 capture tables + 11 rollup columns on `analyses`.
- `003_fk_indexes.sql` — indexes on FK / hot-path columns.
- `004_schema_fixes.sql` — `features_summary` JSONB→TEXT, tree-rollup defaults,
  chunk `UNIQUE(file_id, ordinal)` constraint.
- `019_intent_substrate.sql` — `intent_statements` table (Takeoff intent
  substrate). Statements are the first-class "what this app is meant to do"
  object; gaps/satisfaction are views over them. Code links inline as JSONB.
- `020_claims.sql` — `claims` table (Takeoff Phase 7 coordination). Humans/
  agents claim a statement or feature area; consumed by the MCP tools
  (`claim_intent`, `get_my_gaps`). Partial unique indexes enforce one active
  claim per statement/area.
- `021_intent_group_label.sql` — adds `intent_statements.group_label`: a coarse,
  product-level grouping produced by an LLM pass after bootstrap
  (`services/intent/grouping.js`). `feature_area` (path-derived) stays for
  bootstrap idempotency/reconciliation; the Context tab groups by `group_label`
  and falls back to `feature_area` when null.
- `022_intent_features.sql` — adds `intent_features`: a synthesized feature /
  job-to-be-done roll-up over statements (`services/intent/features.js`). Each
  feature carries a summary + inline persona/job (denormalized; regenerated per
  analysis) and joins to statements via `label = group_label`. `job_id` links to
  a product-map job (`map_jobs.id`) when one was reused, else null.
  NOTE: retired by `023` — `intent_features` is dropped and `features.js` removed.
- `023_job_invariants.sql` — jobs become the confirmation unit and
  `intent_statements` become invariants beneath them. Adds `scope` (job|global),
  `confirmed_via` (direct|job), `confidence`, and `archived` to
  `intent_statements`; a `statement_jobs` many-to-many (invariant <-> `map_jobs`);
  drops `intent_features`; and archives the existing wrong-altitude statements
  (kept as history). Fresh invariants are generated under confirmed jobs by
  `services/intent/generate-invariants.js` + `global-guarantees.js`.
- `024_project_reads.sql` — "The Read" surface. `project_reads` (one row per
  project: derived next-thing-to-build + Pro-stub `read_unlocked` flag gating
  the builder prompt) and `read_claims` (the three slotted claims —
  objective / audience / core_job — with confidence, JSONB evidence, and an
  optional alternative question). `UNIQUE (project_id, slot)` makes re-drafting
  an upsert; settled (human-corrected) claims survive re-analysis.
- `025_github_app_access.sql` — private-repo reads through the Takeoff GitHub
  App. `github_repo_access` (repos each user can read through an installation,
  captured at install/authorize time) and `deployments.github_installation_id`
  (the installation a project reads through; NULL = public, server token).
- `026_processed_pushes.sql` — `processed_pushes`, one row per (project, ref,
  before, after). The webhook handler claims a push here before running the
  Shipped matcher/verifier and auto re-analyze, so a push delivered twice (a
  per-repo hook plus the GitHub App) runs them once.
- `027_waitlist_and_funnel.sql` — `waitlist` (unique on lower(email)) and
  `funnel_events` (closed event set in `lib/telemetry.js`).
- `028_intent_slices.sql` — intent loop V1: `intent_slices` (one row per
  slice, JSONB sub-objects mirroring `lib/slice-types.js`, partial unique
  index = one open slice per project) and `slice_events` (the verification
  log; `kind` from `SLICE_EVENT_KINDS`). Owned by `lib/slice-store.js`.
- `029_github_access_revocation.sql` — `github_repo_access.github_user_id`
  (so a revoked GitHub authorization drops its grants) and
  `deployments.repo_private` (private repos get no public story).
- `030_pr_checks.sql` — Takeoff PR verdict (Milestone 4). `pr_checks`, one row
  per (repo, PR, head sha): verdict, the parsed result, the one Takeoff comment
  and the check run. `services/verdict/runner.js` claims the row first, so a
  duplicate delivery doesn't pay for a second model call.
- `031_project_members.sql` — Takeoff projects, members, invites (Milestone 2).
  `project_members` (owner stays `deployments.user_id`; labels `creator` /
  `builder` never gate access), `project_invites` (by email or GitHub login;
  only a hash of the token is stored), `recommendations` (a committing action
  from a member without GitHub write access, confirmed by one who has it) and
  `user_github_links` (the GitHub account each user connected).
- `038_enable_rls.sql` — turns on row-level security for all 51 tables
  (clears Supabase's `rls_disabled_in_public` and `sensitive_columns_exposed`
  errors) and revokes `anon` / `authenticated` table, sequence and default
  privileges. No policies: the browser never queries tables, and the server
  connects as the tables' owner. Aborts with no changes if any table has a
  different owner than the role running it, and gives up after a 10 s lock
  wait rather than blocking the running app.
