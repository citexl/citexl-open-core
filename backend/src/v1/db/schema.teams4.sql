-- Archiving projects and per-organisation limits. Additive; column changes only run when the column is missing (no table lock at boot).

-- An archived project is hidden from lists and from members and viewers, read-only for owners and admins, and its schedules stop.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'archived_at') THEN
    ALTER TABLE projects ADD COLUMN archived_at timestamptz;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'archived_by') THEN
    ALTER TABLE projects ADD COLUMN archived_by uuid;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS projects_archived_idx ON projects(org_id) WHERE archived_at IS NOT NULL;

-- Limits the platform sets for an organisation. No row, or a null value, means no limit.
CREATE TABLE IF NOT EXISTS org_limits (
  org_id        uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  max_projects  int CHECK (max_projects IS NULL OR max_projects >= 0),
  max_members   int CHECK (max_members IS NULL OR max_members >= 0),
  updated_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
