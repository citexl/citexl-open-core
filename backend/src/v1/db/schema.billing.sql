-- Billing, organisation members and account security. Idempotent (CREATE ... IF NOT EXISTS, ADD COLUMN IF NOT EXISTS);
-- applied after schema.v1.sql. Nothing here is used unless BILLING_ENABLED=true, except members, invitations and verification.

-- ---------------------------------------------------------------------------------------------------------------------
-- Plans. Pay as you go: usage is billed at vendor cost x (1 + markup). A NULL monthly_free_credit_usd means "use the
-- BILLING_FREE_CREDIT_USD setting". `limits` is free-form (for example {"crawl_tier": "standard"}) for other modules.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS plans (
  id                      text PRIMARY KEY,
  name                    text NOT NULL,
  description             text NOT NULL DEFAULT '',
  monthly_price_usd       numeric(12,2) NOT NULL DEFAULT 0,
  yearly_price_usd        numeric(12,2) NOT NULL DEFAULT 0,
  monthly_free_credit_usd numeric(12,4),
  monthly_cap_usd         numeric(12,4),
  limits                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  active                  boolean NOT NULL DEFAULT true,
  sort_order              int NOT NULL DEFAULT 0,
  created_at              timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE plans ADD COLUMN IF NOT EXISTS monthly_price_usd numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE plans ADD COLUMN IF NOT EXISTS yearly_price_usd numeric(12,2) NOT NULL DEFAULT 0;

INSERT INTO plans (id, name, description, monthly_price_usd, yearly_price_usd, monthly_free_credit_usd, monthly_cap_usd, limits, sort_order) VALUES
  ('free', 'Free', 'A free credit every month. Add credit when you need more.', 0, 0, NULL, 25, '{"crawl_tier":"free","max_projects":1,"max_members":2}'::jsonb, 0),
  ('payg', 'Pay as you go', 'Add credit and pay only for the data you use.', 0, 0, NULL, 50, '{"crawl_tier":"starter","max_projects":3,"max_members":5}'::jsonb, 1),
  ('starter', 'Starter', 'One site, run by its owner.', 49, 490, 10, 25, '{"crawl_tier":"starter","max_projects":1,"max_members":2}'::jsonb, 2),
  ('growth', 'Growth', 'A small team or agency with several sites.', 149, 1490, 25, 75, '{"crawl_tier":"growth","max_projects":5,"max_members":5}'::jsonb, 3),
  ('scale', 'Scale', 'Agencies and large sites.', 499, 4990, 75, 250, '{"crawl_tier":"scale","max_projects":20,"max_members":15}'::jsonb, 4)
ON CONFLICT (id) DO UPDATE SET
  monthly_price_usd = CASE WHEN plans.monthly_price_usd = 0 AND EXCLUDED.monthly_price_usd > 0 THEN EXCLUDED.monthly_price_usd ELSE plans.monthly_price_usd END,
  yearly_price_usd = CASE WHEN plans.yearly_price_usd = 0 AND EXCLUDED.yearly_price_usd > 0 THEN EXCLUDED.yearly_price_usd ELSE plans.yearly_price_usd END,
  limits = CASE WHEN plans.limits = '{}'::jsonb THEN EXCLUDED.limits ELSE plans.limits END;

-- API key permission scopes: 'read' (GET / read-only tools) or 'read_write' (full access except human-only approvals).
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'read_write';

-- ---------------------------------------------------------------------------------------------------------------------
-- One billing customer per organisation (created lazily the first time billing touches the organisation).
-- metering_from_event_id: usage_events with a larger id are billed; earlier ones predate billing and are never charged.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customers (
  org_id                   uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id                  text NOT NULL DEFAULT 'free' REFERENCES plans(id),
  provider                 text NOT NULL DEFAULT 'stripe',
  provider_customer_id     text,
  provider_subscription_id text,
  status                   text NOT NULL DEFAULT 'free' CHECK (status IN ('free','active','past_due','cancelled')),
  current_period_start     timestamptz,
  current_period_end       timestamptz,
  cancel_at_period_end     boolean NOT NULL DEFAULT false,
  billing_email            text,
  metering_from_event_id   bigint NOT NULL DEFAULT 0,
  low_credit_notified_at   timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS customers_provider_customer_idx ON customers(provider, provider_customer_id) WHERE provider_customer_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------------
-- The credit ledger. amount_usd is signed: grant, topup > 0; usage, refund < 0; adjustment either way.
-- balance_after is the running balance of the organisation after this row. idempotency_key is unique, so a retried
-- webhook, a replayed usage event or a double-run grant can never post twice.
-- free_part_usd / paid_part_usd: how much of a usage debit came out of the monthly free credit and how much out of
-- paid credit (a row that expires unused free credit carries the expired amount in free_part_usd).
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_ledger (
  id               bigserial PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('grant','usage','topup','refund','adjustment')),
  amount_usd       numeric(14,6) NOT NULL,
  balance_after    numeric(14,6) NOT NULL,
  period           text NOT NULL,
  free_part_usd    numeric(14,6) NOT NULL DEFAULT 0,
  paid_part_usd    numeric(14,6) NOT NULL DEFAULT 0,
  connector        text,
  vendor_cost_usd  numeric(14,6),
  ref_type         text,
  ref_id           text,
  note             text,
  idempotency_key  text NOT NULL UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS credit_ledger_org_idx ON credit_ledger(org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS credit_ledger_org_period_idx ON credit_ledger(org_id, period, kind);

CREATE TABLE IF NOT EXISTS invoices (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider             text NOT NULL DEFAULT 'stripe',
  provider_invoice_id  text NOT NULL UNIQUE,
  number               text,
  status               text NOT NULL DEFAULT 'paid',
  amount_usd           numeric(14,6) NOT NULL DEFAULT 0,
  currency             text NOT NULL DEFAULT 'usd',
  description          text,
  hosted_url           text,
  pdf_url              text,
  period_start         timestamptz,
  period_end           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS invoices_org_idx ON invoices(org_id, created_at DESC);

-- Webhook events already seen, so a redelivered Stripe event is acknowledged and never applied twice.
CREATE TABLE IF NOT EXISTS billing_events (
  event_id      text PRIMARY KEY,
  provider      text NOT NULL DEFAULT 'stripe',
  type          text NOT NULL,
  status        text NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','failed','ignored')),
  org_id        uuid,
  error         text,
  payload       jsonb,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);

-- ---------------------------------------------------------------------------------------------------------------------
-- Organisation members and invitations. users.org_id stays the ACTIVE organisation (the legacy single-org column);
-- org_members is the full list of organisations a person belongs to, with their role in each.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS org_members (
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  invited_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS org_members_user_idx ON org_members(user_id);

-- Every existing account owns the organisation it signed up with.
INSERT INTO org_members (org_id, user_id, role)
SELECT u.org_id, u.id, 'owner' FROM users u WHERE u.org_id IS NOT NULL
ON CONFLICT (org_id, user_id) DO NOTHING;

-- Only the SHA-256 of the invitation token is stored, like sessions, API keys and password resets.
CREATE TABLE IF NOT EXISTS org_invitations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email        text NOT NULL,
  role         text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  token_hash   text NOT NULL UNIQUE,
  invited_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  accepted_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS org_invitations_org_idx ON org_invitations(org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS org_invitations_email_idx ON org_invitations(lower(email));

-- ---------------------------------------------------------------------------------------------------------------------
-- Email verification. (Password reset already exists in schema.sql: password_resets.)
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

CREATE TABLE IF NOT EXISTS email_verifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email       text NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS email_verifications_user_idx ON email_verifications(user_id);
