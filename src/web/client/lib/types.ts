export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED';
export type CIStatus = 'success' | 'failure' | 'pending';
export type ConflictSeverity = 'low' | 'medium' | 'high' | 'critical';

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
  review_decision?: ReviewDecision | null;
  ci_status?: CIStatus | null;
  approvals_count?: number;
  files_touched?: string[];
  file_count?: number;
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
  severity: ConflictSeverity;
  detected_at: number;
  acknowledged_at: number | null;
  reasons?: string[];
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
  conflict_severity: ConflictSeverity | null;
  commit_count_7d: number;
  active_authors: string[];
  files: HotmapFileActivity[];
}

export interface HarvestedDecision {
  id: string;
  repo: string;
  pr_number: number;
  title: string;
  body: string;
  detected_at: number;
  accepted: -1 | 0 | 1;
  related_files?: string[];
}

export interface FileOwner {
  author_login: string;
  pr_count: number;
  total_lines: number;
  last_touched: number;
}

export interface GitCommitFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R';
}

export interface GitCommit {
  hash: string;
  short_hash: string;
  author_name: string;
  author_email: string;
  timestamp: number;
  message: string;
  branch: string;
  files: GitCommitFile[];
}

export interface GitBranch {
  name: string;
  head_sha: string;
  last_commit_at: number;
  author: string;
  is_current: boolean;
  ahead: number;
  behind: number;
}

export interface GitActivityStats {
  total_commits_30d: number;
  contributors_30d: string[];
  most_active_dirs: Array<{ dir: string; commit_count: number }>;
}

export interface GitActivityData {
  commits: GitCommit[];
  branches: GitBranch[];
  stats: GitActivityStats;
}

export interface RecentFileActivity {
  path: string;
  commit_count: number;
  last_changed: number;
  authors: string[];
}

export interface HotmapFileActivity {
  path: string;
  pr_count: number;
  commit_count_7d: number;
  last_changed: number | null;
  authors: string[];
  has_conflict: boolean;
}

export type DecisionAction = 'accept' | 'dismiss';
