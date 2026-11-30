-- Pages (features) an owner or admin has turned off for one person. A row means off; no row means the person gets whatever the organisation has.
-- It can only narrow: a page the organisation does not have stays off for everyone. Additive.
CREATE TABLE IF NOT EXISTS member_features_off (
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature     text NOT NULL,
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, feature)
);

-- Soft delete of an organisation: deleted_at set means it was deleted by a platform admin and can still be restored (or removed for good).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'deleted_at') THEN
    ALTER TABLE organizations ADD COLUMN deleted_at timestamptz;
  END IF;
END $$;

-- Custom roles: a named preset that starts from member or viewer and switches some pages off. A person has at most one.
CREATE TABLE IF NOT EXISTS org_roles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name          text NOT NULL,
  base_role     text NOT NULL CHECK (base_role IN ('member','viewer')),
  features_off  text[] NOT NULL DEFAULT '{}',
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS org_roles_name_idx ON org_roles (org_id, lower(name));

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'org_members' AND column_name = 'custom_role_id') THEN
    ALTER TABLE org_members ADD COLUMN custom_role_id uuid REFERENCES org_roles(id) ON DELETE SET NULL;
  END IF;
END $$;

-- Two-factor sign-in (authenticator app). A row with enabled_at null is a setup that was started but not confirmed.
CREATE TABLE IF NOT EXISTS user_mfa (
  user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc      text NOT NULL,
  enabled_at      timestamptz,
  recovery_hashes text[] NOT NULL DEFAULT '{}',
  last_step       bigint,
  created_at      timestamptz NOT NULL DEFAULT now()
);
