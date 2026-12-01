-- 038_enable_rls.sql
--
-- Close the Supabase Data API (PostgREST / GraphQL) on every Takeoff table.
--
-- Why: Supabase exposes the `public` schema over its Data API to anyone who
-- holds the project's anon key (which is public by design). With row-level
-- security off, that key could read and write every table here: analyses,
-- invites, GitHub links, OAuth-adjacent columns, the funnel/session ids the
-- Supabase linter flagged as `sensitive_columns_exposed`, and so on.
--
-- How the app reaches these tables: only the Node server, over a direct `pg`
-- connection (DATABASE_URL) as the role that ran these migrations and owns
-- every table. The browser never queries tables; supabase-js is used only for
-- Supabase Auth. So:
--
--   * RLS is ENABLED (not FORCED). Postgres does not apply RLS to a table's
--     owner unless it is forced, so the server keeps full access.
--   * No policies are added for `anon` or `authenticated`. With RLS on and no
--     policy, those roles see zero rows and cannot write.
--   * Their table/sequence privileges are also revoked, so the Data API
--     answers "permission denied" instead of an empty list. `service_role`
--     (BYPASSRLS, server-side only) is left alone.
--   * Default privileges are revoked too, so a table added by a later
--     migration is not handed to anon/authenticated automatically.
--     `migrations-rls.test.js` additionally fails CI if a new table is
--     created without enabling RLS.
--
-- Requirement: the server's DATABASE_URL role must be the tables' owner (the
-- same `postgres` role DATABASE_URL_DIRECT uses) or have BYPASSRLS. The guard
-- below aborts this migration — changing nothing — if any listed table is
-- owned by someone else, since that role would then lose access.
--
-- Idempotent: safe to re-run under migrate:force.

DO $$
DECLARE
  t text;
  tbl regclass;
  owner_name text;
  takeoff_tables text[] := ARRAY[
    'agreement_votes',
    'agreements',
    'analyses',
    'analysis_events',
    'analysis_file_chunks',
    'analysis_files',
    'analysis_llm_calls',
    'ask_messages',
    'ask_threads',
    'build_entries',
    'claims',
    'code_index_files',
    'code_index_import_specs',
    'code_index_imports',
    'code_index_repos',
    'code_index_symbols',
    'commit_reviews',
    'deployments',
    'drift_decisions',
    'fix_prompt_events',
    'fix_prompts',
    'funnel_events',
    'github_repo_access',
    'intent_slices',
    'intent_statements',
    'map_edges',
    'map_entities',
    'map_jobs',
    'map_personas',
    'notification_outbox',
    'pr_checks',
    'processed_pushes',
    'product_maps',
    'project_events',
    'project_invites',
    'project_members',
    'project_reads',
    'project_services',
    'read_claims',
    'recommendations',
    'review_files',
    'reviews',
    'schema_migrations',
    'shipped_items',
    'slice_events',
    'statement_jobs',
    'suggestions',
    'user_github_links',
    'v2_security_shares',
    'waitlist',
    'webhook_events'
  ];
  api_roles text[];
  r text;
BEGIN
  SELECT coalesce(array_agg(rolname), '{}')
    INTO api_roles
    FROM pg_roles
   WHERE rolname IN ('anon', 'authenticated');

  -- Guard first, so a mismatch leaves every table untouched.
  FOREACH t IN ARRAY takeoff_tables LOOP
    tbl := to_regclass(format('public.%I', t));
    CONTINUE WHEN tbl IS NULL;
    SELECT pg_get_userbyid(relowner) INTO owner_name FROM pg_class WHERE oid = tbl;
    IF owner_name <> current_user THEN
      RAISE EXCEPTION
        '038_enable_rls: public.% is owned by %, not %. The server reads tables as their owner; with RLS on, a non-owner role without BYPASSRLS would see no rows. Aborting with no changes.',
        t, owner_name, current_user;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY takeoff_tables LOOP
    tbl := to_regclass(format('public.%I', t));
    CONTINUE WHEN tbl IS NULL;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    FOREACH r IN ARRAY api_roles LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
    END LOOP;
  END LOOP;

  -- Sequences behind SERIAL/IDENTITY columns: the Data API roles never need them.
  FOREACH r IN ARRAY api_roles LOOP
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
  END LOOP;
END $$;
