PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;

CREATE TABLE IF NOT EXISTS rate_limit (
  resource TEXT PRIMARY KEY,
  remaining INTEGER NOT NULL,
  reset_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cache_entries (
  resource_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  etag TEXT,
  ttl_seconds INTEGER NOT NULL DEFAULT 300
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  author_login TEXT NOT NULL,
  title TEXT NOT NULL,
  head_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  head_repo TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  last_commit_at INTEGER,
  last_commit_sha TEXT,
  merge_base_sha TEXT,
  activity_score REAL NOT NULL DEFAULT 1.0,
  is_stale INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE(repo, pr_number)
);

CREATE INDEX IF NOT EXISTS idx_prs_repo_state ON pull_requests(repo, state);

CREATE TABLE IF NOT EXISTS file_touch_index (
  file_path TEXT NOT NULL,
  repo TEXT NOT NULL,
  branch TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  author_login TEXT NOT NULL,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (file_path, repo, branch)
);

CREATE INDEX IF NOT EXISTS idx_file_touch ON file_touch_index(repo, file_path);

CREATE TABLE IF NOT EXISTS conflict_alerts (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  branch_a TEXT NOT NULL,
  branch_b TEXT NOT NULL,
  pr_number_a INTEGER NOT NULL,
  pr_number_b INTEGER NOT NULL,
  author_a TEXT NOT NULL,
  author_b TEXT NOT NULL,
  shared_files TEXT NOT NULL,
  severity TEXT NOT NULL,
  reasons TEXT DEFAULT '[]',
  detected_at INTEGER NOT NULL,
  acknowledged_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_conflicts_repo ON conflict_alerts(repo, acknowledged_at);

CREATE TABLE IF NOT EXISTS pr_relationships (
  repo TEXT NOT NULL,
  parent_pr INTEGER NOT NULL,
  child_pr INTEGER NOT NULL,
  relationship TEXT NOT NULL,
  PRIMARY KEY (repo, parent_pr, child_pr)
);

CREATE TABLE IF NOT EXISTS context_cache (
  repo TEXT NOT NULL,
  tier TEXT NOT NULL,
  content TEXT NOT NULL,
  team_state_hash TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  token_count INTEGER,
  PRIMARY KEY (repo, tier)
);

CREATE TABLE IF NOT EXISTS team_state (
  repo TEXT PRIMARY KEY,
  state_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- file_history: files from merged/closed PRs (ownership + catchup)
CREATE TABLE IF NOT EXISTS file_history (
  file_path TEXT NOT NULL,
  repo TEXT NOT NULL,
  author_login TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  merged_at INTEGER NOT NULL,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (file_path, repo, pr_number)
);
CREATE INDEX IF NOT EXISTS idx_file_history ON file_history(repo, file_path);

-- user_checkpoints: last-seen state per repo (for catchup)
CREATE TABLE IF NOT EXISTS user_checkpoints (
  repo TEXT PRIMARY KEY,
  last_active_at INTEGER NOT NULL,
  last_seen_merged_at INTEGER
);

-- harvested_decisions: auto-extracted decisions from PR bodies
CREATE TABLE IF NOT EXISTS harvested_decisions (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  detected_at INTEGER NOT NULL,
  accepted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_harvested_decisions ON harvested_decisions(repo, accepted);

-- pr_file_patches: actual diff patches per file per PR (from GitHub API)
CREATE TABLE IF NOT EXISTS pr_file_patches (
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  patch TEXT,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo, pr_number, file_path)
);
CREATE INDEX IF NOT EXISTS idx_patches_file ON pr_file_patches(repo, file_path);

-- pr_review_comments: review comments from GitHub PRs (line-level)
CREATE TABLE IF NOT EXISTS pr_review_comments (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  comment_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  file_path TEXT NOT NULL,
  line_number INTEGER,
  side TEXT DEFAULT 'RIGHT',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(repo, pr_number, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_comments_file ON pr_review_comments(repo, file_path);
CREATE INDEX IF NOT EXISTS idx_comments_pr ON pr_review_comments(repo, pr_number);

-- repo_commits: recent commits fetched from GitHub API (team activity)
CREATE TABLE IF NOT EXISTS repo_commits (
  sha TEXT NOT NULL,
  repo TEXT NOT NULL,
  short_sha TEXT NOT NULL,
  author_login TEXT NOT NULL,
  author_name TEXT NOT NULL,
  message TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  branch TEXT,
  PRIMARY KEY (repo, sha)
);
CREATE INDEX IF NOT EXISTS idx_commits_repo_time ON repo_commits(repo, committed_at DESC);

-- ═══════════════════════════════════════════════════════════════════════════
-- CODE INTELLIGENCE TABLES
-- ═══════════════════════════════════════════════════════════════════════════

-- symbols: functions, classes, methods, interfaces, type aliases
CREATE TABLE IF NOT EXISTS symbols (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  file_path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  is_exported INTEGER DEFAULT 0,
  parent_id TEXT,
  parameter_count INTEGER DEFAULT 0,
  return_type TEXT,
  is_async INTEGER DEFAULT 0,
  content TEXT,
  indexed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sym_file ON symbols(repo, file_path);
CREATE INDEX IF NOT EXISTS idx_sym_name ON symbols(repo, name);
CREATE INDEX IF NOT EXISTS idx_sym_lines ON symbols(repo, file_path, start_line, end_line);
CREATE INDEX IF NOT EXISTS idx_sym_parent ON symbols(parent_id);

-- symbol_refs: calls, imports, extends, implements edges
CREATE TABLE IF NOT EXISTS symbol_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  type TEXT NOT NULL,
  confidence REAL DEFAULT 0.9,
  resolution_tier INTEGER,
  UNIQUE(repo, source_id, target_id, type)
);
CREATE INDEX IF NOT EXISTS idx_refs_source ON symbol_refs(repo, source_id);
CREATE INDEX IF NOT EXISTS idx_refs_target ON symbol_refs(repo, target_id);

-- import_map: cross-file import resolution
CREATE TABLE IF NOT EXISTS import_map (
  repo TEXT NOT NULL,
  importer_path TEXT NOT NULL,
  imported_path TEXT NOT NULL,
  local_name TEXT NOT NULL DEFAULT '',
  exported_name TEXT,
  is_default INTEGER DEFAULT 0,
  PRIMARY KEY (repo, importer_path, imported_path, local_name)
);
CREATE INDEX IF NOT EXISTS idx_import_imported ON import_map(repo, imported_path);

-- file_index: content hashes for incremental indexing
CREATE TABLE IF NOT EXISTS file_index (
  file_path TEXT NOT NULL,
  repo TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  symbol_count INTEGER DEFAULT 0,
  indexed_at INTEGER NOT NULL,
  PRIMARY KEY (repo, file_path)
);
