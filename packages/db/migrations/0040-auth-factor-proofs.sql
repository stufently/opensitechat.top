CREATE TABLE auth_factor_session_proofs (
  session_id text PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  factor_id text NOT NULL,
  factor_fingerprint text NOT NULL CHECK (factor_fingerprint ~ '^[a-f0-9]{64}$'),
  verified_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE auth_factor_attempts (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  window_started_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts BETWEEN 1 AND 10)
);
REVOKE ALL ON auth_factor_session_proofs, auth_factor_attempts FROM PUBLIC, osc_tenant, osc_job, osc_realtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_factor_session_proofs, auth_factor_attempts TO osc_auth;
