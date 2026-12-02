-- Internal accounts: an organisation a platform admin marks as internal is never charged, metered or limited (for our own use).
-- Additive and idempotent; applied after schema.billing4.sql.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_exempt boolean NOT NULL DEFAULT false;
