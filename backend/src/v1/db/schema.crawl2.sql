-- Crawler and audit engine, part 2 (R5): resumable crawls, progress, crawler credentials, link checks.
-- Idempotent and additive; applied after schema.v1.sql (lexical order).

-- A crawl_runs row marked resumable is worked in slices by the `crawl_large` job until its frontier is empty or its page cap is reached.
ALTER TABLE crawl_runs ADD COLUMN IF NOT EXISTS resumable boolean NOT NULL DEFAULT false;

ALTER TABLE crawl_runs ADD COLUMN IF NOT EXISTS config    jsonb   NOT NULL DEFAULT '{}'::jsonb;

-- page_cap, max_depth, tier, slice budget
ALTER TABLE crawl_runs ADD COLUMN IF NOT EXISTS slices    int     NOT NULL DEFAULT 0;

-- Every URL a resumable crawl has found, with what happened to it. This table is the crawl's memory across slices and restarts.
CREATE TABLE IF NOT EXISTS crawl_frontier (
  id              bigserial PRIMARY KEY,
  project_id      uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id          uuid NOT NULL REFERENCES crawl_runs(id) ON DELETE CASCADE,
  url             text NOT NULL,
  depth           int  NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'pending',   -- pending | fetching | done | skipped | error
  skip_reason     text,                              -- robots | not_html | over_depth | unchanged_304 (done, not skipped) ...
  http_status     int,
  error           text,
  attempts        int  NOT NULL DEFAULT 0,
  discovered_from text,
  discovered_at   timestamptz NOT NULL DEFAULT now(),
  fetched_at      timestamptz,
  UNIQUE (run_id, url)
);

CREATE INDEX IF NOT EXISTS crawl_frontier_next_idx ON crawl_frontier(run_id, status, depth, id);

-- One small row per crawl run: what the audit screen shows for the crawl step.
CREATE TABLE IF NOT EXISTS crawl_progress (
  run_id               uuid PRIMARY KEY REFERENCES crawl_runs(id) ON DELETE CASCADE,
  project_id           uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  phase                text NOT NULL DEFAULT 'crawl',     -- crawl | external_links | finishing | done
  pages_done           int  NOT NULL DEFAULT 0,
  pages_total_estimate int  NOT NULL DEFAULT 0,
  last_url             text,
  meta                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crawl_progress_project_idx ON crawl_progress(project_id, updated_at DESC);

-- Credentials for crawling a gated site (staging behind basic auth, a session cookie, a bearer header). One per project.
-- The secret is AES-256-GCM encrypted (data/secrets.js); `hint` is the only part ever shown. Sent only to `host`.
CREATE TABLE IF NOT EXISTS crawl_credentials (
  project_id  uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  kind        text NOT NULL,                  -- basic | cookie | header
  host        text NOT NULL,
  secret_enc  text NOT NULL,
  hint        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Results of capped, polite HEAD checks of links and images the crawl did not fetch as pages.
CREATE TABLE IF NOT EXISTS link_checks (
  id          bigserial PRIMARY KEY,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url         text NOT NULL,
  kind        text NOT NULL DEFAULT 'external',   -- external | image
  status      int,
  final_url   text,
  error       text,
  class       text,                               -- ok | redirect | broken | blocked | timeout | error | unverifiable
  bytes       bigint,                             -- content-length for images
  sources     jsonb NOT NULL DEFAULT '[]'::jsonb, -- up to 5 pages that link to it
  source_count int NOT NULL DEFAULT 0,
  checked_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, url)
);

CREATE INDEX IF NOT EXISTS link_checks_project_idx ON link_checks(project_id, kind, class);
