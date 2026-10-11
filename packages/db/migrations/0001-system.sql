CREATE EXTENSION IF NOT EXISTS vector;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_tenant') THEN CREATE ROLE osc_tenant NOLOGIN NOBYPASSRLS; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_auth') THEN CREATE ROLE osc_auth NOLOGIN NOBYPASSRLS; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_job') THEN CREATE ROLE osc_job NOLOGIN NOBYPASSRLS; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_realtime') THEN CREATE ROLE osc_realtime NOLOGIN NOBYPASSRLS; END IF;
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO osc_tenant,osc_auth,osc_job,osc_realtime;
GRANT SELECT ON schema_migrations TO osc_tenant,osc_auth,osc_job,osc_realtime;
