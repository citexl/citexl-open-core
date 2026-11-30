-- One website is one project per organisation (see lib/site-key.js). The unique index is created only when the data already satisfies it, so an
-- existing database with older duplicates still starts; the code paths enforce the rule either way. Another organisation may track the same site.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'projects_org_site_key') THEN
    IF NOT EXISTS (
      SELECT 1 FROM projects
       GROUP BY org_id, lower(regexp_replace(regexp_replace(url, '^https?://(www\.)?', '', 'i'), '[/?#].*$', ''))
      HAVING count(*) > 1
    ) THEN
      CREATE UNIQUE INDEX projects_org_site_key ON projects (org_id, (lower(regexp_replace(regexp_replace(url, '^https?://(www\.)?', '', 'i'), '[/?#].*$', ''))));
    ELSE
      RAISE NOTICE 'projects_org_site_key not created: some organisation already has the same website twice. Merge or delete the duplicates, then restart.';
    END IF;
  END IF;
END $$;

-- A project name that is really an address (https://example.com/) becomes the plain host (example.com). Idempotent: once fixed, nothing matches.
UPDATE projects
   SET name = regexp_replace(regexp_replace(regexp_replace(name, '^https?://(www\.)?', '', 'i'), '^www\.', '', 'i'), '/.*$', '')
 WHERE name ~* '^(https?://|www\.)' AND name !~ '\s';
