CREATE TABLE setup_bootstrap (
 id integer PRIMARY KEY CHECK(id=1),
 token_hash text NOT NULL CHECK(token_hash ~ '^[0-9a-f]{64}$'),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 consumed_at timestamptz
);
REVOKE ALL ON setup_bootstrap FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON setup_bootstrap TO osc_auth;
