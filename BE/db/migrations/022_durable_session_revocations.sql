CREATE TABLE IF NOT EXISTS revoked_photographer_sessions (
    jti TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS revoked_photographer_sessions_expires_at_idx
    ON revoked_photographer_sessions (expires_at);
