// Config stored in .devsync/config.json
export interface DevSyncConfig {
  repo: string;
  owner: string;
  name: string;
  base_branch: string;
  workflow: 'pr-based' | 'trunk' | 'auto';
  stale_pr_days: number;
  team_members: string[];
  context_refresh_interval: number;
}

export interface PullRequest {
  id?: number;
  repo: string;
  pr_number: number;
  author_login: string;
  title: string;
  head_branch: string;
  base_branch: string;
  head_repo: string;
  state: 'open' | 'closed' | 'merged';
  last_commit_at: number | null;
  last_commit_sha: string | null;
  merge_base_sha: string | null;
  activity_score: number;
  is_stale: number;
  updated_at: number;
  is_draft?: number;
  review_decision?: string | null;
  ci_status?: string | null;
  approvals_count?: number;
}

export interface FileTouchEntry {
  file_path: string;
  repo: string;
  branch: string;
  pr_number: number;
  author_login: string;
  additions: number;
  deletions: number;
  line_ranges?: string | null;
  updated_at: number;
}

export interface ConflictAlert {
  id: string;
  repo: string;
  branch_a: string;
  branch_b: string;
  pr_number_a: number;
  pr_number_b: number;
  author_a: string;
  author_b: string;
  shared_files: string[];
  severity: 'low' | 'medium' | 'high' | 'critical';
  reasons?: string[];
  detected_at: number;
  acknowledged_at: number | null;
}

export type ContextTier = 'micro' | 'standard' | 'full';

export interface ContextCache {
  repo: string;
  tier: ContextTier;
  content: string;
  team_state_hash: string;
  generated_at: number;
  token_count: number | null;
}

export interface RateLimitState {
  resource: string;
  remaining: number;
  reset_at: number;
  updated_at: number;
}

export interface CacheEntry {
  resource_key: string;
  payload: string;
  fetched_at: number;
  etag: string | null;
  ttl_seconds: number;
}

export interface ConflictDetectionResult {
  branch_a: string;
  branch_b: string;
  pr_number_a: number;
  pr_number_b: number;
  author_a: string;
  author_b: string;
  shared_files: string[];
  severity: ConflictAlert['severity'];
  reasons?: string[];
}
