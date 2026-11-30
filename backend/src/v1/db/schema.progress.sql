-- Long jobs report how far they are: { done, total, unit, current, ok, failed, log:[{at,level,message}] }. Additive.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS progress jsonb;
