-- mpdash change to the upstream file (deploy/supabase/UPSTREAM.md): no service role shares
-- the superuser password POSTGRES_PASSWORD. auth (supabase_auth_admin) and rest
-- (authenticator) get their own generated passwords; roles of the removed services
-- (pgbouncer, functions, storage) get no password at all, so they cannot log in by
-- password. An empty variable sets PASSWORD NULL as well (fail closed).
-- mpdash change: the image config sets log_statement=ddl, and ALTER USER ... PASSWORD is DDL,
-- so statement logging (and statement text in pgaudit, pg_stat_statements and error
-- reports) is off for this session before any password is sent.
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET log_min_duration_statement = -1;
SET pgaudit.log = 'none';
SET pg_stat_statements.track_utility = off;
\set authenticator_pass `echo "$AUTHENTICATOR_DB_PASSWORD"`
\set auth_admin_pass `echo "$AUTH_ADMIN_DB_PASSWORD"`

ALTER USER authenticator WITH PASSWORD :'authenticator_pass';
ALTER USER supabase_auth_admin WITH PASSWORD :'auth_admin_pass';
ALTER USER pgbouncer WITH PASSWORD NULL;
-- mpdash change: this image (supabase/postgres 17.6) no longer creates supabase_functions_admin
-- (upstream webhooks.sql does, mpdash does not mount it). A bare ALTER failed and stopped
-- migrate.sh before its migrations, so auth functions stayed owned by postgres and Auth died
-- with «must be owner of function uid».
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_functions_admin') THEN
    ALTER ROLE supabase_functions_admin WITH PASSWORD NULL;
  END IF;
END $$;
ALTER USER supabase_storage_admin WITH PASSWORD NULL;
