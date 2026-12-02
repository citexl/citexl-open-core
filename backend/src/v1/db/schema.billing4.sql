-- Automatic credit top-up and invoice emails. Additive and idempotent; applied after schema.billing3.sql.
--
-- Auto-reload: when the credit balance drops below auto_reload_below_usd, the card on the organisation's subscription is charged
-- auto_reload_amount_usd, up to auto_reload_monthly_cap_usd a month. A failed charge switches it off and tells the owners.
-- Invoice emails: a receipt for every paid invoice and top-up goes to the owners, and to invoice_email_extra when one is set.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_enabled     boolean       NOT NULL DEFAULT false;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_below_usd   numeric(10,2) NOT NULL DEFAULT 5;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_amount_usd  numeric(10,2) NOT NULL DEFAULT 20;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_monthly_cap_usd numeric(10,2) NOT NULL DEFAULT 100;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_last_at     timestamptz;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_last_error  text;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS auto_reload_running_at  timestamptz;

-- a lock so two jobs finishing together charge once
ALTER TABLE customers ADD COLUMN IF NOT EXISTS invoice_emails_enabled  boolean       NOT NULL DEFAULT true;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS invoice_email_extra     text;

-- Enterprise's "Talk to us" opens the CiteXL contact and demo form on the marketing site, not an email address.
UPDATE plans SET cta_href = 'https://citexl.com/demo', updated_at = now()
 WHERE id = 'enterprise' AND (cta_href IS NULL OR cta_href LIKE 'mailto:%' OR cta_href LIKE '%citexl.com/contact%');
