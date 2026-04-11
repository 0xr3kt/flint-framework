import type Database from 'better-sqlite3';
import type { FileTouchEntry } from '../../types.js';

export function upsertFileTouches(db: Database.Database, entries: FileTouchEntry[]): void {
  const stmt = db.prepare(`
    INSERT INTO file_touch_index (file_path, repo, branch, pr_number, author_login, additions, deletions, line_ranges, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path, repo, branch) DO UPDATE SET
      pr_number = excluded.pr_number,
      author_login = excluded.author_login,
      additions = excluded.additions,
      deletions = excluded.deletions,
      line_ranges = excluded.line_ranges,
      updated_at = excluded.updated_at
  `);

  const insertMany = db.transaction((entries: FileTouchEntry[]) => {
    for (const e of entries) {
      stmt.run(e.file_path, e.repo, e.branch, e.pr_number, e.author_login, e.additions, e.deletions, e.line_ranges ?? null, e.updated_at);
    }
  });

  insertMany(entries);
}

export function getFileTouchesForBranch(
  db: Database.Database,
  repo: string,
  branch: string
): FileTouchEntry[] {
  return db.prepare(
    'SELECT * FROM file_touch_index WHERE repo = ? AND branch = ?'
  ).all(repo, branch) as FileTouchEntry[];
}

export function clearBranchFiles(db: Database.Database, repo: string, branch: string): void {
  db.prepare('DELETE FROM file_touch_index WHERE repo = ? AND branch = ?').run(repo, branch);
}
