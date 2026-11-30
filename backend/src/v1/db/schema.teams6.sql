-- Which websites an API key (and so Claude over MCP, and n8n) may reach. On unless an owner or admin turns it off. Additive; the column is
-- only added when it is missing, so boot takes no table lock.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'api_access') THEN
    ALTER TABLE projects ADD COLUMN api_access boolean NOT NULL DEFAULT true;
  END IF;
END $$;
