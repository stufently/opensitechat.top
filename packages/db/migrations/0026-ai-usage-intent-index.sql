CREATE INDEX ai_usage_intents_pending_idx ON ai_usage_intents(created_at,run_id)WHERE state='pending';
