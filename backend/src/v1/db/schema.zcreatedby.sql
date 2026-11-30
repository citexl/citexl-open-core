-- Who added each project. New projects record it when they are created; existing ones are filled from the earliest person who was given
-- access to them (the creator is always the first), or failing that the earliest person recorded in the audit log. Additive and idempotent.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id) ON DELETE SET NULL;

UPDATE projects p SET created_by = x.user_id
  FROM (
    SELECT DISTINCT ON (project_id) project_id, user_id FROM project_members ORDER BY project_id, created_at ASC
  ) x
 WHERE p.created_by IS NULL AND x.project_id = p.id;

UPDATE projects p SET created_by = x.actor_id::uuid
  FROM (
    SELECT DISTINCT ON (project_id) project_id, actor_id FROM audit_log
     WHERE actor_type = 'user' AND project_id IS NOT NULL AND actor_id ~ '^[0-9a-f-]{36}$'
     ORDER BY project_id, created_at ASC
  ) x
 WHERE p.created_by IS NULL AND x.project_id = p.id AND EXISTS (SELECT 1 FROM users u WHERE u.id = x.actor_id::uuid);
