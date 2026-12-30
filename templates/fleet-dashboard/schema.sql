-- CC Orchestrations D1 (SQLite) Schema: Per-Worker Orderbook & Progress Feed
-- Retention policy: 60 days for progress_updates and terminal work_orders
-- (completed / failed / cancelled), pruned daily via Worker Cron Trigger.

CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  worker_slug TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'in_progress', 'waiting_operator', 'completed', 'failed', 'cancelled')),
  external_ref TEXT,
  claimed_by TEXT NOT NULL DEFAULT '',
  claimed_at TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL DEFAULT '',
  result_summary TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_external_ref
  ON work_orders(worker_slug, external_ref)
  WHERE external_ref IS NOT NULL AND external_ref != '';

CREATE INDEX IF NOT EXISTS idx_work_orders_queue
  ON work_orders(worker_slug, status, priority ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_work_orders_updated
  ON work_orders(updated_at DESC);

CREATE TABLE IF NOT EXISTS progress_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  worker_slug TEXT NOT NULL,
  order_id TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL DEFAULT 'progress',
  percent INTEGER,
  summary TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  author TEXT NOT NULL DEFAULT 'orchestrator',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_progress_worker_time
  ON progress_updates(worker_slug, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_progress_order_time
  ON progress_updates(order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_progress_time
  ON progress_updates(created_at DESC);

CREATE TABLE IF NOT EXISTS external_waits (
  id TEXT PRIMARY KEY,
  worker_slug TEXT NOT NULL,
  item_ref TEXT NOT NULL,
  what TEXT NOT NULL,
  who_acts TEXT NOT NULL DEFAULT '',
  how_observed TEXT NOT NULL DEFAULT '',
  atlas TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'cleared')),
  set_date TEXT NOT NULL DEFAULT '',
  cleared_date TEXT NOT NULL DEFAULT '',
  cleared_words TEXT NOT NULL DEFAULT '',
  third_party_notice_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(worker_slug, item_ref, what)
);

CREATE INDEX IF NOT EXISTS idx_external_waits_worker_state
  ON external_waits(worker_slug, state, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_external_waits_item
  ON external_waits(worker_slug, item_ref);

CREATE TABLE IF NOT EXISTS staged_doc_bundles (
  id TEXT PRIMARY KEY,
  project_slug TEXT NOT NULL DEFAULT '',
  crew_slug TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  raw_bundle TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'imported', 'discarded')),
  source TEXT NOT NULL DEFAULT 'gemini-live',
  created_by TEXT NOT NULL DEFAULT 'operator',
  imported_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  imported_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_staged_doc_bundles_status_time
  ON staged_doc_bundles(status, created_at DESC);

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  tags TEXT NOT NULL DEFAULT '',
  external_ref TEXT,
  status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox', 'routed', 'archived')),
  routed_worker_slug TEXT NOT NULL DEFAULT '',
  routed_order_id TEXT NOT NULL DEFAULT '',
  routed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ideas_external_ref
  ON ideas(external_ref)
  WHERE external_ref IS NOT NULL AND external_ref != '';

CREATE INDEX IF NOT EXISTS idx_ideas_status_time
  ON ideas(status, created_at DESC);

CREATE TABLE IF NOT EXISTS standup_sessions (
  token TEXT PRIMARY KEY,
  project_slug TEXT NOT NULL,
  crew_slug TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  idea_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  post_count INTEGER NOT NULL DEFAULT 0,
  last_bundle_id TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'operator',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_posted_at TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_standup_sessions_project
  ON standup_sessions(project_slug, status, created_at DESC);

CREATE TABLE IF NOT EXISTS road_projects (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  brief TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'briefing'
    CHECK (status IN ('briefing', 'active', 'paused', 'archived')),
  super_docs_ready INTEGER NOT NULL DEFAULT 0,
  target_gh_org TEXT NOT NULL DEFAULT '',
  target_gh_token_enc TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'operator',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_road_projects_status_time
  ON road_projects(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_supers (
  id TEXT PRIMARY KEY,
  project_slug TEXT NOT NULL,
  crew_slug TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  machine TEXT NOT NULL DEFAULT 'same',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  created_by TEXT NOT NULL DEFAULT 'operator',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_supers_project
  ON project_supers(project_slug, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_project_supers_crew
  ON project_supers(crew_slug, status, created_at DESC);

CREATE TABLE IF NOT EXISTS project_crews (
  slug TEXT PRIMARY KEY,
  project_slug TEXT NOT NULL,
  crew_type TEXT NOT NULL DEFAULT 'roadwork' CHECK (crew_type IN ('roadwork', 'utility')),
  plane_name TEXT NOT NULL DEFAULT '',
  nexus_repo_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_crews_project
  ON project_crews(project_slug, created_at ASC);

CREATE TABLE IF NOT EXISTS crew_chat_modes (
  worker_slug TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'advised' CHECK (mode IN ('chat', 'advised', 'auto')),
  auto_expires_at TEXT NOT NULL DEFAULT '',
  auto_acknowledged_at TEXT NOT NULL DEFAULT '',
  auto_acknowledged_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS crew_super_advice (
  id TEXT PRIMARY KEY,
  worker_slug TEXT NOT NULL,
  judgement TEXT NOT NULL,
  suggested_prompt TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT 'super',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crew_super_advice_worker
  ON crew_super_advice(worker_slug, status, created_at DESC);

CREATE TABLE IF NOT EXISTS project_repos (
  id TEXT PRIMARY KEY,
  project_slug TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  html_url TEXT NOT NULL,
  clone_url TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  description TEXT NOT NULL DEFAULT '',
  rw_token_enc TEXT NOT NULL DEFAULT '',
  rw_token_name TEXT NOT NULL DEFAULT '',
  rw_token_updated_at TEXT NOT NULL DEFAULT '',
  ro_token_enc TEXT NOT NULL DEFAULT '',
  ro_token_name TEXT NOT NULL DEFAULT '',
  ro_token_updated_at TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'operator',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_slug, full_name)
);

CREATE INDEX IF NOT EXISTS idx_project_repos_project
  ON project_repos(project_slug, created_at ASC);

CREATE TABLE IF NOT EXISTS crew_repos (
  id TEXT PRIMARY KEY,
  crew_slug TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'target' CHECK (role IN ('target', 'reference')),
  mount_dir TEXT NOT NULL DEFAULT '',
  scope_paths TEXT NOT NULL DEFAULT '',
  branch_prefix TEXT NOT NULL DEFAULT '',
  secret_key TEXT NOT NULL DEFAULT '',
  last_synced_at TEXT NOT NULL DEFAULT '',
  last_sync_status TEXT NOT NULL DEFAULT '',
  last_sync_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(crew_slug, repo_id)
);

CREATE INDEX IF NOT EXISTS idx_crew_repos_crew
  ON crew_repos(crew_slug, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_crew_repos_repo
  ON crew_repos(repo_id, crew_slug ASC);

CREATE TABLE IF NOT EXISTS project_api_providers (
  id TEXT PRIMARY KEY,
  project_slug TEXT NOT NULL,
  provider_slug TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL,
  auth_scheme TEXT NOT NULL DEFAULT 'bearer' CHECK (auth_scheme IN ('bearer', 'x-api-key')),
  api_key_enc TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_slug, provider_slug)
);

CREATE INDEX IF NOT EXISTS idx_project_api_providers_project
  ON project_api_providers(project_slug, created_at ASC);

CREATE TABLE IF NOT EXISTS project_model_routes (
  project_slug TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('opus', 'sonnet', 'haiku')),
  provider_slug TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_slug, tier)
);

CREATE TABLE IF NOT EXISTS crew_billing_config (
  crew_slug TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'claude-sub' CHECK (mode IN ('claude-sub', 'broker')),
  opus_provider TEXT NOT NULL DEFAULT '',
  opus_model TEXT NOT NULL DEFAULT '',
  sonnet_provider TEXT NOT NULL DEFAULT '',
  sonnet_model TEXT NOT NULL DEFAULT '',
  haiku_provider TEXT NOT NULL DEFAULT '',
  haiku_model TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sub_send_slots (
  account_key TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_slot_at_ms INTEGER NOT NULL DEFAULT 0,
  last_crew_slug TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works_access_members (
  email TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('operator', 'preview')),
  added_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
