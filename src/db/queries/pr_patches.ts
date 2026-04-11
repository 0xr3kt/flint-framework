import type Database from 'better-sqlite3';

export interface PatchEntry {
  repo: string;
  pr_number: number;
  file_path: string;
  patch: string | null;
  additions: number;
  deletions: number;
}

export function upsertPatch(db: Database.Database, entry: PatchEntry & { updated_at: number }): void {
  db.prepare(`
    INSERT OR REPLACE INTO pr_file_patches
      (repo, pr_number, file_path, patch, additions, deletions, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(entry.repo, entry.pr_number, entry.file_path, entry.patch, entry.additions, entry.deletions, entry.updated_at);
}

export function upsertPatches(db: Database.Database, entries: Array<PatchEntry & { updated_at: number }>): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO pr_file_patches
      (repo, pr_number, file_path, patch, additions, deletions, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (const e of entries) {
      stmt.run(e.repo, e.pr_number, e.file_path, e.patch, e.additions, e.deletions, e.updated_at);
    }
  })();
}

/** Get the diff patch for a specific file in a specific PR. */
export function getFilePatch(
  db: Database.Database, repo: string, prNumber: number, filePath: string,
): string | null {
  const row = db.prepare(
    'SELECT patch FROM pr_file_patches WHERE repo = ? AND pr_number = ? AND file_path = ?'
  ).get(repo, prNumber, filePath) as { patch: string | null } | undefined;
  return row?.patch ?? null;
}

/** Get all patches for a file across all open PRs. */
export function getFilePatches(
  db: Database.Database, repo: string, filePath: string,
): Array<{ pr_number: number; patch: string | null; additions: number; deletions: number }> {
  return db.prepare(`
    SELECT p.pr_number, p.patch, p.additions, p.deletions
    FROM pr_file_patches p
    JOIN pull_requests pr ON pr.repo = p.repo AND pr.pr_number = p.pr_number
    WHERE p.repo = ? AND p.file_path = ? AND pr.state = 'open' AND pr.is_stale = 0
    ORDER BY p.pr_number
  `).all(repo, filePath) as Array<{ pr_number: number; patch: string | null; additions: number; deletions: number }>;
}

/** Clean up patches for PRs that are no longer open. */
export function pruneClosedPatches(db: Database.Database, repo: string): void {
  db.prepare(`
    DELETE FROM pr_file_patches WHERE repo = ? AND pr_number NOT IN
      (SELECT pr_number FROM pull_requests WHERE repo = ? AND state = 'open')
  `).run(repo, repo);
}
