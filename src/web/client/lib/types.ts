export interface PullRequest {
  id: number;
  repo: string;
  pr_number: number;
  author_login: string;
  title: string;
  head_branch: string;
  base_branch: string;
  state: string;
  last_commit_at: number | null;
  activity_score: number;
  is_stale: number;
  updated_at: number;
  is_draft?: number;
  review_decision?: string | null;
  ci_status?: string | null;
  approvals_count?: number;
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
  shared_files: string | string[];
  severity: 'low' | 'medium' | 'high' | 'critical';
  detected_at: number;
  acknowledged_at: number | null;
  reasons?: string | string[];
}

export interface DaemonStatus {
  sync_complete: boolean;
  last_sync_at: number | null;
  data_age_seconds: number | null;
  rate_limit: { remaining: number; reset_at: number } | null;
  uptime_seconds: number;
  db_path: string;
  version: string;
  poll_interval_seconds?: number;
  consecutive_failures?: number;
  has_github_token?: boolean;
}

export interface HotmapEntry {
  dir: string;
  pr_count: number;
  conflict_severity: string | null;
}

export interface HarvestedDecision {
  id: string;
  repo: string;
  pr_number: number;
  title: string;
  body: string;
  detected_at: number;
  accepted: number;
}

export interface FileOwner {
  author_login: string;
  pr_count: number;
  total_lines: number;
  last_touched: number;
}
