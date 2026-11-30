-- Settings that belong to the whole platform, not to a user or project (for example the Meta app CiteXL signs customers in with).
-- Set by an admin in CiteXL, stored encrypted; the server environment is only a fallback.
CREATE TABLE IF NOT EXISTS platform_settings (
  key         text PRIMARY KEY,
  value_enc   text NOT NULL,
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
