import type Database from 'better-sqlite3';

export interface RepoCommit {
  sha: string;
  repo: string;
  short_sha: string;
  author_login: string;
  author_name: string;
  message: string;
  committed_at: number;
  branch: string | null;
}

export function upsertCommits(db: Database.Database, commits: RepoCommit[]): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO repo_commits (sha, repo, short_sha, author_login, author_name, message, committed_at, branch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const tx = db.transaction(() => {
    for (const c of commits) {
      stmt.run(c.sha, c.repo, c.short_sha, c.author_login, c.author_name, c.message, c.committed_at, c.branch);
    }
  });
  tx();
}

export function getRecentCommits(db: Database.Database, repo: string, days = 30, limit = 100): RepoCommit[] {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  return db.prepare(`
    SELECT * FROM repo_commits
    WHERE repo = ? AND committed_at > ?
    ORDER BY committed_at DESC
    LIMIT ?
  `).all(repo, since, limit) as RepoCommit[];
}

export function cleanOldCommits(db: Database.Database, repo: string, days = 90): void {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  db.prepare('DELETE FROM repo_commits WHERE repo = ? AND committed_at < ?').run(repo, cutoff);
}
