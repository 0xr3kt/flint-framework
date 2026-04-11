import type Database from 'better-sqlite3';
import type { PullRequest } from '../../types.js';

export function upsertPullRequest(db: Database.Database, pr: Omit<PullRequest, 'id'>): void {
  db.prepare(`
    INSERT INTO pull_requests (
      repo, pr_number, author_login, title, head_branch, base_branch,
      head_repo, state, last_commit_at, last_commit_sha, merge_base_sha,
      activity_score, is_stale, updated_at,
      is_draft, review_decision, ci_status, approvals_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(repo, pr_number) DO UPDATE SET
      author_login = excluded.author_login,
      title = excluded.title,
      head_branch = excluded.head_branch,
      base_branch = excluded.base_branch,
      head_repo = excluded.head_repo,
      state = excluded.state,
      last_commit_at = excluded.last_commit_at,
      last_commit_sha = excluded.last_commit_sha,
      merge_base_sha = excluded.merge_base_sha,
      activity_score = excluded.activity_score,
      is_stale = excluded.is_stale,
      updated_at = excluded.updated_at,
      is_draft = excluded.is_draft,
      review_decision = excluded.review_decision,
      ci_status = excluded.ci_status,
      approvals_count = excluded.approvals_count
  `).run(
    pr.repo, pr.pr_number, pr.author_login, pr.title,
    pr.head_branch, pr.base_branch, pr.head_repo, pr.state,
    pr.last_commit_at, pr.last_commit_sha, pr.merge_base_sha,
    pr.activity_score, pr.is_stale, pr.updated_at,
    pr.is_draft ?? 0, pr.review_decision ?? null, pr.ci_status ?? null, pr.approvals_count ?? 0
  );
}

export function getPullRequests(
  db: Database.Database,
  repo: string,
  state: 'open' | 'closed' | 'merged' = 'open'
): PullRequest[] {
  return db.prepare(
    'SELECT * FROM pull_requests WHERE repo = ? AND state = ? ORDER BY updated_at DESC'
  ).all(repo, state) as PullRequest[];
}

export function updateActivityScores(db: Database.Database, repo: string): void {
  const now = Math.floor(Date.now() / 1000);
  const secondsPerDay = 86400;
  // score = 0.9^days_since_last_commit
  db.prepare(`
    UPDATE pull_requests
    SET
      activity_score = CASE
        WHEN last_commit_at IS NULL THEN 0.0
        ELSE POWER(0.9, CAST((? - last_commit_at) AS REAL) / ?)
      END,
      is_stale = CASE
        WHEN last_commit_at IS NULL THEN 1
        WHEN POWER(0.9, CAST((? - last_commit_at) AS REAL) / ?) < 0.1 THEN 1
        ELSE 0
      END
    WHERE repo = ? AND state = 'open'
  `).run(now, secondsPerDay, now, secondsPerDay, repo);
}

export function markPrClosed(db: Database.Database, repo: string, prNumber: number): void {
  db.prepare(
    "UPDATE pull_requests SET state = 'closed', updated_at = ? WHERE repo = ? AND pr_number = ?"
  ).run(Math.floor(Date.now() / 1000), repo, prNumber);
}
