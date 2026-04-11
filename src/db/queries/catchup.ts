import type Database from 'better-sqlite3';

export function getCheckpoint(db: Database.Database, repo: string): { last_active_at: number; last_seen_merged_at: number | null } | null {
  return db.prepare('SELECT last_active_at, last_seen_merged_at FROM user_checkpoints WHERE repo = ?').get(repo) as { last_active_at: number; last_seen_merged_at: number | null } | null;
}

export function updateCheckpoint(db: Database.Database, repo: string, lastSeenMergedAt?: number): void {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO user_checkpoints (repo, last_active_at, last_seen_merged_at)
    VALUES (?, ?, ?)
    ON CONFLICT(repo) DO UPDATE SET
      last_active_at = excluded.last_active_at,
      last_seen_merged_at = COALESCE(excluded.last_seen_merged_at, last_seen_merged_at)
  `).run(repo, now, lastSeenMergedAt ?? null);
}
