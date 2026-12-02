-- Plan entitlements and failed-payment grace. Additive and idempotent; applied after schema.billing.sql.

-- When a payment first failed (cleared when the customer is active again). Paid work stays open for BILLING_GRACE_DAYS after this.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS past_due_since timestamptz;

-- Quotas the Free plan starts with. They are plain numbers in plans.limits and an owner can change them in the plans table.
--   ai_answers_per_month  AI engine answers collected in a calendar month
--   max_keywords          keywords tracked across the organisation
--   email_reveals         outreach email lookups per month (0 means the plan does not include them)
-- A key a plan leaves out is not limited by that quota. Only added when missing, so an edited value is never overwritten.
UPDATE plans SET limits = limits || '{"ai_answers_per_month":60}'::jsonb WHERE id = 'free' AND NOT (limits ? 'ai_answers_per_month');

UPDATE plans SET limits = limits || '{"max_keywords":10}'::jsonb         WHERE id = 'free' AND NOT (limits ? 'max_keywords');

UPDATE plans SET limits = limits || '{"email_reveals":0}'::jsonb         WHERE id = 'free' AND NOT (limits ? 'email_reveals');

-- The pay-as-you-go plan was first seeded with a crawl tier name that is not a tier ("standard"), which fell back to the largest tier.
UPDATE plans SET limits = jsonb_set(limits, '{crawl_tier}', '"starter"') WHERE id = 'payg' AND limits->>'crawl_tier' = 'standard';
