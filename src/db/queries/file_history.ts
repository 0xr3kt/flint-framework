import type Database from 'better-sqlite3';

export interface FileHistoryEntry {
  file_path: string;
  repo: string;
  author_login: string;
  pr_number: number;
  merged_at: number;
  additions: number;
  deletions: number;
}

/** When a PR closes/merges, move its files from file_touch_index → file_history. */
export function archivePrFiles(db: Database.Database, repo: string, prNumber: number, mergedAt: number): void {
  const rows = db.prepare(
    'SELECT * FROM file_touch_index WHERE repo = ? AND pr_number = ?'
  ).all(repo, prNumber) as Array<{ file_path: string; author_login: string; additions: number; deletions: number }>;

  if (rows.length === 0) return;

  const insert = db.prepare(`
    INSERT OR REPLACE INTO file_history (file_path, repo, author_login, pr_number, merged_at, additions, deletions)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    for (const row of rows) {
      insert.run(row.file_path, repo, row.author_login, prNumber, mergedAt, row.additions, row.deletions);
    }
    db.prepare('DELETE FROM file_touch_index WHERE repo = ? AND pr_number = ?').run(repo, prNumber);
  })();
}

/** Get ownership scores for a file — sorted by recency-weighted contribution. */
export function getFileOwners(
  db: Database.Database,
  repo: string,
  filePath: string,
  limitDays = 90
): Array<{ author_login: string; pr_count: number; total_lines: number; last_touched: number }> {
  const since = Math.floor(Date.now() / 1000) - limitDays * 86400;
  return db.prepare(`
    SELECT author_login,
           COUNT(*) as pr_count,
           SUM(additions + deletions) as total_lines,
           MAX(merged_at) as last_touched
    FROM file_history
    WHERE repo = ? AND file_path = ? AND merged_at > ?
    GROUP BY author_login
    ORDER BY pr_count DESC, total_lines DESC
    LIMIT 5
  `).all(repo, filePath, since) as Array<{ author_login: string; pr_count: number; total_lines: number; last_touched: number }>;
}

/** Get merged PRs since a timestamp, with their touched files. */
export function getMergedPrsSince(
  db: Database.Database,
  repo: string,
  since: number
): Array<{ pr_number: number; author_login: string; merged_at: number; files: string[] }> {
  const rows = db.prepare(`
    SELECT pr_number, author_login, merged_at,
           json_group_array(file_path) as files
    FROM file_history
    WHERE repo = ? AND merged_at > ?
    GROUP BY pr_number
    ORDER BY merged_at DESC
    LIMIT 50
  `).all(repo, since) as Array<{ pr_number: number; author_login: string; merged_at: number; files: string }>;
  return rows.map(r => ({ ...r, files: JSON.parse(r.files) as string[] }));
}

/** Delete file_history rows older than maxDays. Run on daemon startup. */
export function pruneFileHistory(db: Database.Database, maxDays = 90): void {
  const cutoff = Math.floor(Date.now() / 1000) - maxDays * 86400;
  db.prepare('DELETE FROM file_history WHERE merged_at < ?').run(cutoff);
}
