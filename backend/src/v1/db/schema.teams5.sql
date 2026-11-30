-- CiteXL-wide defaults for limits and spend caps, and per-service monthly caps. Additive.

-- One row per default. key is max_projects, max_members or monthly_cap_usd. No row means: no limit (or, for the cap, the server's DEFAULT_ORG_MONTHLY_CAP_USD).
CREATE TABLE IF NOT EXISTS platform_defaults (
  key         text PRIMARY KEY,
  value       numeric(14,4) NOT NULL CHECK (value >= 0),
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
