-- A session can be ended by the system (signed in on another device) without being deleted, so the device that was signed out can be told why.
-- Additive and idempotent.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ended_at timestamptz;

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ended_reason text;

CREATE INDEX IF NOT EXISTS sessions_user_active_idx ON sessions(user_id, created_at DESC) WHERE ended_at IS NULL;
