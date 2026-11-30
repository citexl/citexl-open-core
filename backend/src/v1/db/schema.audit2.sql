-- Whole-site audit, part 2: per-run page snapshots (so two audits can be compared) and per-page AI analysis (cached by content).
-- Additive and idempotent.

-- One row per page per crawl run: the state of the site at the end of that run. The pages table holds only the latest state.
CREATE TABLE IF NOT EXISTS crawl_snapshot (
  id           bigserial PRIMARY KEY,
  project_id   uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id       uuid NOT NULL REFERENCES crawl_runs(id) ON DELETE CASCADE,
  url          text NOT NULL,
  status       int,
  title        text,
  canonical    text,
  content_hash text,
  word_count   int,
  depth        int,
  critical     int NOT NULL DEFAULT 0,
  warning      int NOT NULL DEFAULT 0,
  info         int NOT NULL DEFAULT 0,
  issue_keys   text[] NOT NULL DEFAULT '{}',   -- "rule_id:check_key" for every open finding on the page
  captured_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, url)
);

CREATE INDEX IF NOT EXISTS crawl_snapshot_project_run_idx ON crawl_snapshot(project_id, run_id);
