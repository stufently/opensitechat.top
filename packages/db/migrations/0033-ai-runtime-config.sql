-- Historical runs have no invented config snapshot and therefore fail closed.
ALTER TABLE ai_runs ADD COLUMN runtime_config jsonb,
 ADD CONSTRAINT ai_runtime_config_object CHECK(runtime_config IS NULL OR jsonb_typeof(runtime_config)='object');
-- ai.finish uses existing tenant-scoped scheduler rows and the metadata-only
-- due_ai_lifecycle(kind, limit) job-role discovery function from migration 0032.
