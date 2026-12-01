// Row-level security on every Takeoff table (migration 038_enable_rls.sql).
//
// Two layers:
//   1. A static check that always runs: every table any migration creates
//      (and does not later drop) must have RLS turned on — either listed in
//      038 or enabled by its own later migration. This is what stops a new
//      table from reopening the Supabase Data API hole.
//   2. A live check against a throwaway Postgres, run when TEST_DATABASE_URL
//      is set (CI starts one, and the check fails rather than skips in CI if
//      it is missing). It recreates Supabase's API roles, applies every
//      migration as a non-superuser owner the way the runner does, and checks
//      that the server role can still read and write while anon and
//      authenticated can do neither.
//
// TEST_DATABASE_URL must point at a disposable cluster as a superuser: the
// live check drops and recreates a database named takeoff_rls_test and leaves
// the roles anon, authenticated, takeoff_rls_owner and takeoff_rls_other.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const RLS_MIGRATION = '038_enable_rls.sql';

function migrationFiles() {
  return fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
}

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
}

function tableNames(sql, verb) {
  const re = new RegExp(
    `^\\s*${verb}\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:"?public"?\\.)?"?([a-z0-9_]+)"?`,
    'gim'
  );
  return [...stripComments(sql).matchAll(re)].map((m) => m[1].toLowerCase());
}

function rlsListedIn038() {
  const sql = stripComments(fs.readFileSync(path.join(MIGRATIONS_DIR, RLS_MIGRATION), 'utf8'));
  const block = sql.match(/takeoff_tables\s+text\[\]\s*:=\s*ARRAY\[([\s\S]*?)\]/i);
  assert.ok(block, `${RLS_MIGRATION} should declare takeoff_tables`);
  return new Set([...block[1].matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]));
}

function enabledInline(sql) {
  const re = /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s+enable\s+row\s+level\s+security/gim;
  return [...stripComments(sql).matchAll(re)].map((m) => m[1].toLowerCase());
}

// Tables that exist after every migration has run, per the SQL itself.
function liveTablesFromSql() {
  const live = new Set(['schema_migrations']); // created by lib/migrate.js
  const enabled = new Set();
  for (const f of migrationFiles()) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
    for (const t of tableNames(sql, 'create')) live.add(t);
    for (const t of tableNames(sql, 'drop')) live.delete(t);
    if (f > RLS_MIGRATION) for (const t of enabledInline(sql)) enabled.add(t);
  }
  return { live, enabled };
}

test('every table a migration creates has row-level security turned on', () => {
  const listed = rlsListedIn038();
  const { live, enabled } = liveTablesFromSql();
  const missing = [...live].filter((t) => !listed.has(t) && !enabled.has(t)).sort();
  assert.deepEqual(
    missing,
    [],
    `These tables are reachable through Supabase's Data API with RLS off. ` +
      `In the migration that creates a table, add ` +
      `"ALTER TABLE <name> ENABLE ROW LEVEL SECURITY;" (see migrations/README.md).`
  );
});

test('038 lists only tables the migrations actually create', () => {
  const { live } = liveTablesFromSql();
  const stale = [...rlsListedIn038()].filter((t) => !live.has(t)).sort();
  assert.deepEqual(stale, []);
});

// ── Live check ────────────────────────────────────────────────────

const DB_URL = process.env.TEST_DATABASE_URL;

const SKIP_LIVE = !DB_URL && !process.env.CI && 'TEST_DATABASE_URL not set';

test('live: server role keeps access, anon and authenticated are shut out', { skip: SKIP_LIVE }, async () => {
  assert.ok(DB_URL, 'TEST_DATABASE_URL must be set in CI');
  const { Client } = require('pg');
  const DB = 'takeoff_rls_test';
  const OWNER = 'takeoff_rls_owner';
  const OWNER_PW = 'rls-test-only';
  const OTHER = 'takeoff_rls_other';

  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    // Supabase's API roles. NOLOGIN like the real ones; SET ROLE reaches them.
    for (const role of ['anon', 'authenticated']) {
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
    }
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER}') THEN CREATE ROLE ${OWNER} LOGIN PASSWORD '${OWNER_PW}' NOSUPERUSER NOBYPASSRLS; END IF; END $$`);
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OTHER}') THEN CREATE ROLE ${OTHER} NOLOGIN; END IF; END $$`);
    await admin.query(`GRANT anon, authenticated, ${OTHER} TO ${OWNER}`);
    await admin.query(`CREATE DATABASE ${DB} OWNER ${OWNER}`);
  } finally {
    await admin.end();
  }

  const url = new URL(DB_URL);
  url.username = OWNER;
  url.password = OWNER_PW;
  url.pathname = `/${DB}`;
  const db = new Client({ connectionString: url.toString() });
  try {
    await db.connect();
    // What Supabase does for the postgres role: the API roles get everything
    // in public by default. 038 must undo this for Takeoff's tables.
    await db.query('GRANT USAGE ON SCHEMA public TO anon, authenticated');
    await db.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated');
    await db.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated');

    // Same steps as lib/migrate.js, minus the advisory lock and SSL.
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const files = migrationFiles();
    for (const f of files) {
      await db.query('BEGIN');
      await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
      await db.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [f]);
      await db.query('COMMIT');
    }

    // Re-running 038 (migrate:force) must succeed; the checks below then
    // describe the state after the re-run.
    await db.query('BEGIN');
    await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, RLS_MIGRATION), 'utf8'));
    await db.query('COMMIT');

    const { rows: tables } = await db.query(
      `SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 1`
    );
    assert.ok(tables.length >= 50, `expected the full schema, got ${tables.length} tables`);
    const off = tables.filter((t) => !t.relrowsecurity).map((t) => t.relname);
    assert.deepEqual(off, [], 'every public table has RLS on');
    const forced = tables.filter((t) => t.relforcerowsecurity).map((t) => t.relname);
    assert.deepEqual(forced, [], 'RLS is not forced, so the owning server role keeps access');

    // The database agrees with what the static check parsed from the SQL, so
    // anything the parser misses (a view, a table made in a DO block) fails here.
    assert.deepEqual(new Set(tables.map((t) => t.relname)), liveTablesFromSql().live);

    // The server role (table owner) still reads and writes.
    await db.query(`INSERT INTO waitlist (id, email, source) VALUES ('rls-test', 'rls@example.com', 'test')`);
    const { rows: wl } = await db.query(`SELECT email FROM waitlist`);
    assert.equal(wl.length, 1);
    const { rows: sm } = await db.query('SELECT count(*)::int AS n FROM schema_migrations');
    assert.equal(sm[0].n, files.length);

    // A table created after 038 is not handed to the API roles by default.
    await db.query('CREATE TABLE rls_future_probe (id int)');

    for (const role of ['anon', 'authenticated']) {
      await db.query(`SET ROLE ${role}`);
      for (const { relname } of tables) {
        await assert.rejects(
          db.query(`SELECT 1 FROM public.${relname} LIMIT 1`),
          /permission denied/,
          `${role} must not read ${relname}`
        );
      }
      await assert.rejects(
        db.query(`INSERT INTO waitlist (id, email, source) VALUES ('evil', 'evil@example.com', 'x')`),
        /permission denied/,
        `${role} must not write waitlist`
      );
      await assert.rejects(db.query('SELECT 1 FROM rls_future_probe'), /permission denied/);
      await db.query('RESET ROLE');
    }

    // The ownership guard: a table owned by another role aborts 038 with
    // nothing changed.
    await db.query(`GRANT CREATE ON SCHEMA public TO ${OTHER}`); // needed to own a table there
    await db.query(`ALTER TABLE waitlist DISABLE ROW LEVEL SECURITY`);
    await db.query(`ALTER TABLE waitlist OWNER TO ${OTHER}`);
    await db.query('BEGIN');
    await assert.rejects(
      db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, RLS_MIGRATION), 'utf8')),
      /038_enable_rls: public\.waitlist is owned by/
    );
    await db.query('ROLLBACK');
    const { rows: after } = await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.waitlist'::regclass`);
    assert.equal(after[0].relrowsecurity, false, 'guard aborted before changing anything');
  } finally {
    await db.end().catch(() => {});
    const admin2 = new Client({ connectionString: DB_URL });
    try {
      await admin2.connect();
      await admin2.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    } catch (err) {
      console.warn(`[migrations-rls.test] cleanup failed: ${err.message}`);
    } finally {
      await admin2.end().catch(() => {});
    }
  }
});
