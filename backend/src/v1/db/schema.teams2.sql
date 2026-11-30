-- Sign-in with Google and Microsoft, joining by company email domain, suspending a person or an organisation. Additive and idempotent.

-- A sign-in identity from an outside provider: (provider, the provider's own subject id) belongs to one account.
CREATE TABLE IF NOT EXISTS user_identities (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider       text NOT NULL CHECK (provider IN ('google','microsoft')),
  subject        text NOT NULL,
  email          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz,
  UNIQUE (provider, subject)
);

CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities(user_id);

-- One row per sign-in in progress: the state we sent, the PKCE verifier and the nonce. Rows are single use and expire after 15 minutes.
CREATE TABLE IF NOT EXISTS oauth_login_states (
  state         text PRIMARY KEY,
  provider      text NOT NULL,
  verifier      text NOT NULL,
  nonce         text NOT NULL,
  next_path     text,
  invite_token  text,
  link_user_id  uuid REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'last_login_at') THEN
    ALTER TABLE users ADD COLUMN last_login_at timestamptz;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'user_agent') THEN
    ALTER TABLE sessions ADD COLUMN user_agent text;
  END IF;
END $$;

-- A suspended member keeps their history but cannot sign in to the organisation; a suspended organisation cannot be used by anyone in it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'org_members' AND column_name = 'disabled_at') THEN
    ALTER TABLE org_members ADD COLUMN disabled_at timestamptz;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'suspended_at') THEN
    ALTER TABLE organizations ADD COLUMN suspended_at timestamptz;
  END IF;
END $$;

-- Join by company email: people whose verified email is on this domain join the organisation with this role. One organisation per domain.
CREATE TABLE IF NOT EXISTS org_domains (
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  domain      text NOT NULL,
  join_role   text NOT NULL DEFAULT 'viewer' CHECK (join_role IN ('member','viewer')),
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, domain)
);

CREATE UNIQUE INDEX IF NOT EXISTS org_domains_domain_idx ON org_domains(domain);
