-- Teams: a viewer role, project-level sharing and invitations that can carry project access. All additive and idempotent.
--
-- Model (see docs/TEAMS.md):
--   organisation role   owner | admin | member | viewer        (org_members.role)
--   project access      editor | viewer, per person, per project (project_members)
-- Owners and admins reach every project in the organisation. Members and viewers reach only the projects shared with them; a
-- viewer can never change anything, whatever a project says. A project a member creates is shared with them as editor.

-- 'viewer' joins the allowed organisation roles. The CHECK constraints were created inline, so they carry Postgres' default names.
-- Only touched when the constraint does not yet allow 'viewer', so a normal start changes nothing and takes no lock.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_members_role_check' AND pg_get_constraintdef(oid) LIKE '%viewer%') THEN
    ALTER TABLE org_members DROP CONSTRAINT IF EXISTS org_members_role_check;
    ALTER TABLE org_members ADD CONSTRAINT org_members_role_check CHECK (role IN ('owner','admin','member','viewer'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_invitations_role_check' AND pg_get_constraintdef(oid) LIKE '%viewer%') THEN
    ALTER TABLE org_invitations DROP CONSTRAINT IF EXISTS org_invitations_role_check;
    ALTER TABLE org_invitations ADD CONSTRAINT org_invitations_role_check CHECK (role IN ('admin','member','viewer'));
  END IF;
END $$;

-- The projects an invitation grants when it is accepted: [{"project_id": "<uuid>", "role": "editor" | "viewer"}].
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'org_invitations' AND column_name = 'project_grants') THEN
    ALTER TABLE org_invitations ADD COLUMN project_grants jsonb NOT NULL DEFAULT '[]'::jsonb;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS project_members (
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'viewer' CHECK (role IN ('editor','viewer')),
  added_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS project_members_user_idx ON project_members(user_id);
