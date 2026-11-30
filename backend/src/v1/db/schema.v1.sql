-- CiteXL v1 schema (the data model). Applied by migrate() on every boot after schema.sql.
-- Idempotent: CREATE TABLE IF NOT EXISTS and ALTER TABLE ... ADD COLUMN IF NOT EXISTS only.
-- Existing tables (projects, keywords, competitors, ...) keep their shape; this file only adds to them.

-- ---------- additions to existing tables ----------

ALTER TABLE projects ADD COLUMN IF NOT EXISTS domain        text;

-- ---------- config tables, seeded from the doc (see db/seeds.js) ----------

CREATE TABLE IF NOT EXISTS crawler_policies (
  id             serial PRIMARY KEY,
  vendor         text NOT NULL,
  token          text NOT NULL,
  controls       text NOT NULL,
  honours_robots text NOT NULL,
  audit_rule     text NOT NULL,
  kind           text NOT NULL DEFAULT 'crawler',  -- crawler | verification
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  UNIQUE (vendor, token)
);

-- ---------- crawl, pages, issues ----------

CREATE TABLE IF NOT EXISTS crawl_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id        uuid,
  status        text NOT NULL DEFAULT 'running',  -- running | done | failed
  mode          text NOT NULL DEFAULT 'sampled',  -- full | sampled
  pages_crawled int NOT NULL DEFAULT 0,
  stats         jsonb NOT NULL DEFAULT '{}'::jsonb,
  site          jsonb NOT NULL DEFAULT '{}'::jsonb, -- robots.txt text, sitemap urls, llms.txt, headers
  error         text,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE INDEX IF NOT EXISTS crawl_runs_project_idx ON crawl_runs(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS pages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url              text NOT NULL,
  status           int,
  canonical        text,
  robots_meta      text,
  title            text,
  meta_description text,
  h1_count         int,
  heading_outline  jsonb NOT NULL DEFAULT '[]'::jsonb,
  schema_types     text[] NOT NULL DEFAULT '{}',
  word_count       int,
  content_hash     text,
  date_modified    timestamptz,
  depth            int,
  inbound_internal int NOT NULL DEFAULT 0,
  extra            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- headers, etag, lastmod, links, jsonld, body excerpt
  first_seen       timestamptz NOT NULL DEFAULT now(),
  last_crawled     timestamptz,
  UNIQUE (project_id, url)
);

CREATE INDEX IF NOT EXISTS pages_project_idx ON pages(project_id);

CREATE TABLE IF NOT EXISTS page_issues (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  page_id     uuid REFERENCES pages(id) ON DELETE CASCADE,   -- null for site-level issues
  rule_id     text NOT NULL,
  check_key   text NOT NULL,
  fingerprint text NOT NULL,
  severity    text NOT NULL,                  -- critical | warning | info
  message     text NOT NULL DEFAULT '',
  evidence    jsonb NOT NULL DEFAULT '{}'::jsonb,
  state       text NOT NULL DEFAULT 'open',   -- open | fix_proposed | applied | verified | regressed | resolved
  verified_at timestamptz,
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE (project_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS page_issues_project_idx ON page_issues(project_id, state);

CREATE INDEX IF NOT EXISTS page_issues_page_idx ON page_issues(page_id);

-- ---------- queue, money, traceability ----------

CREATE TABLE IF NOT EXISTS jobs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id     uuid REFERENCES projects(id) ON DELETE CASCADE,
  kind           text NOT NULL,
  connector      text,
  payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
  status         text NOT NULL DEFAULT 'queued', -- queued | running | succeeded | failed | parked | not_configured
  cost_estimate  numeric(12,6) NOT NULL DEFAULT 0,
  cost_actual    numeric(12,6) NOT NULL DEFAULT 0,
  attempts       int NOT NULL DEFAULT 0,
  result         jsonb,
  error          text,
  parked_reason  text,
  request_id     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  started_at     timestamptz,
  ended_at       timestamptz
);

CREATE INDEX IF NOT EXISTS jobs_org_idx ON jobs(org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS jobs_project_idx ON jobs(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS org_caps (
  org_id          uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  monthly_cap_usd numeric(12,4) NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id         bigserial PRIMARY KEY,
  org_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connector  text NOT NULL,
  period     text NOT NULL,                  -- YYYY-MM
  spend      numeric(14,6) NOT NULL DEFAULT 0,
  cap        numeric(14,6),                  -- optional per-connector cap
  UNIQUE (org_id, connector, period)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id         bigserial PRIMARY KEY,
  org_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id     uuid,
  connector  text NOT NULL,
  cost       numeric(14,6) NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_events_org_idx ON usage_events(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id          bigserial PRIMARY KEY,
  org_id      uuid,
  project_id  uuid,
  actor_type  text NOT NULL,                 -- user | api_key | job | system
  actor_id    text,
  action      text NOT NULL,
  entity_type text,
  entity_id   text,
  before      jsonb,
  after       jsonb,
  request_id  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_project_idx ON audit_log(project_id, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log(entity_type, entity_id);

CREATE TABLE IF NOT EXISTS entity_versions (
  id             bigserial PRIMARY KEY,
  project_id     uuid,
  entity_type    text NOT NULL,              -- page | issue | prompt | keyword | fix | config
  entity_id      text NOT NULL,
  version        int NOT NULL,
  snapshot       jsonb NOT NULL,
  changed_fields text[] NOT NULL DEFAULT '{}',
  source         text NOT NULL,              -- crawl | user | fix | config
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, version)
);

CREATE INDEX IF NOT EXISTS entity_versions_project_idx ON entity_versions(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS job_logs (
  id          bigserial PRIMARY KEY,
  job_id      uuid NOT NULL,
  level       text NOT NULL,
  message     text NOT NULL,
  connector   text,
  cost        numeric(14,6),
  latency_ms  int,
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS job_logs_job_idx ON job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS metric_series (
  id          bigserial PRIMARY KEY,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  metric      text NOT NULL,
  engine      text,
  value       numeric,
  n           int,
  run_id      text,
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  captured_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS metric_series_idx ON metric_series(project_id, metric, captured_at DESC);
