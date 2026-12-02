-- Plans, prices, trials, coupons, offers and manual grants, all editable by a platform admin and linked to Stripe by id.
-- Additive and idempotent; applied after schema.billing2.sql.

-- ---------------------------------------------------------------------------------------------------------------------
-- Plans: the marketing side and the Stripe links. `limits` (already there) holds the numbers the app enforces.
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE plans ADD COLUMN IF NOT EXISTS stripe_product_id  text;

ALTER TABLE plans ADD COLUMN IF NOT EXISTS stripe_price_month text;

-- the Stripe price a monthly subscriber pays; set by "Sync to Stripe"
ALTER TABLE plans ADD COLUMN IF NOT EXISTS stripe_price_year  text;

ALTER TABLE plans ADD COLUMN IF NOT EXISTS trial_days         int NOT NULL DEFAULT 0 CHECK (trial_days >= 0 AND trial_days <= 90);

ALTER TABLE plans ADD COLUMN IF NOT EXISTS visible            boolean NOT NULL DEFAULT true;

-- listed on the billing and pricing pages
ALTER TABLE plans ADD COLUMN IF NOT EXISTS badge              text;

-- for example "Most teams start here"
ALTER TABLE plans ADD COLUMN IF NOT EXISTS features           jsonb NOT NULL DEFAULT '[]'::jsonb;

-- extra bullet lines shown on the plan card
ALTER TABLE plans ADD COLUMN IF NOT EXISTS contact_sales      boolean NOT NULL DEFAULT false;

-- no checkout: the card says "Talk to us"
ALTER TABLE plans ADD COLUMN IF NOT EXISTS cta_href           text;

-- where "Talk to us" goes
ALTER TABLE plans ADD COLUMN IF NOT EXISTS yearly_months_free int NOT NULL DEFAULT 2;

-- yearly price = (12 - this) x monthly, as a suggestion in the admin form
ALTER TABLE plans ADD COLUMN IF NOT EXISTS updated_at         timestamptz NOT NULL DEFAULT now();

ALTER TABLE plans ADD COLUMN IF NOT EXISTS updated_by         uuid;

INSERT INTO plans (id, name, description, monthly_price_usd, yearly_price_usd, monthly_free_credit_usd, monthly_cap_usd, limits, sort_order, contact_sales, badge)
VALUES ('enterprise', 'Enterprise', 'Custom limits, invoice billing and a dedicated worker, by contract.', 0, 0, NULL, NULL,
        '{"crawl_tier":"scale"}'::jsonb, 5, true, NULL)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------
-- Customers: the trial end Stripe reports, the coupon in use, and whether the free trial was already used (one trial per organisation).
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE customers ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS trial_used    boolean NOT NULL DEFAULT false;
