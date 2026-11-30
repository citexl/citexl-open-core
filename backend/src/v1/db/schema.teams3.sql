-- Organisation settings and per-organisation feature flags. Additive and idempotent.

-- Small preferences an organisation sets for itself: {"country": "IN", "timezone": "Asia/Kolkata"}.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'settings') THEN
    ALTER TABLE organizations ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'::jsonb;
  END IF;
END $$;

-- Which pages (features) an organisation can use. A feature with no row is ON, so nothing changes until the platform turns one off.
CREATE TABLE IF NOT EXISTS org_features (
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  feature     text NOT NULL,
  enabled     boolean NOT NULL,
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, feature)
);
