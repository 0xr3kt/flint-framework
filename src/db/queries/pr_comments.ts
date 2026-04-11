import type Database from 'better-sqlite3';
import { nanoid } from 'nanoid';

export interface PRComment {
  repo: string;
  pr_number: number;
  comment_id: number;
  author: string;
  body: string;
  file_path: string;
  line_number: number | null;
  side: string;
  created_at: number;
  updated_at: number;
}

export function upsertComment(db: Database.Database, c: PRComment): void {
  db.prepare(`
    INSERT OR REPLACE INTO pr_review_comments
      (id, repo, pr_number, comment_id, author, body, file_path, line_number, side, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(nanoid(8), c.repo, c.pr_number, c.comment_id, c.author, c.body, c.file_path, c.line_number, c.side, c.created_at, c.updated_at);
}

export function upsertComments(db: Database.Database, comments: PRComment[]): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO pr_review_comments
      (id, repo, pr_number, comment_id, author, body, file_path, line_number, side, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (const c of comments) {
      stmt.run(nanoid(8), c.repo, c.pr_number, c.comment_id, c.author, c.body, c.file_path, c.line_number, c.side, c.created_at, c.updated_at);
    }
  })();
}

/** Get all review comments for a specific file across open PRs. */
export function getFileComments(
  db: Database.Database, repo: string, filePath: string,
): Array<PRComment & { pr_title: string; pr_author: string }> {
  return db.prepare(`
    SELECT c.*, pr.title as pr_title, pr.author_login as pr_author
    FROM pr_review_comments c
    JOIN pull_requests pr ON pr.repo = c.repo AND pr.pr_number = c.pr_number
    WHERE c.repo = ? AND c.file_path = ? AND pr.state = 'open'
    ORDER BY c.created_at DESC
    LIMIT 20
  `).all(repo, filePath) as Array<PRComment & { pr_title: string; pr_author: string }>;
}

/** Get all comments for a specific PR. */
export function getPRComments(
  db: Database.Database, repo: string, prNumber: number,
): PRComment[] {
  return db.prepare(
    'SELECT * FROM pr_review_comments WHERE repo = ? AND pr_number = ? ORDER BY created_at'
  ).all(repo, prNumber) as PRComment[];
}

/** Get comments for a specific file in a specific PR. */
export function getFilePRComments(
  db: Database.Database, repo: string, prNumber: number, filePath: string,
): PRComment[] {
  return db.prepare(
    'SELECT * FROM pr_review_comments WHERE repo = ? AND pr_number = ? AND file_path = ? ORDER BY line_number, created_at'
  ).all(repo, prNumber, filePath) as PRComment[];
}

/** Clean up comments for PRs that are no longer open. */
export function pruneClosedComments(db: Database.Database, repo: string): void {
  db.prepare(`
    DELETE FROM pr_review_comments WHERE repo = ? AND pr_number NOT IN
      (SELECT pr_number FROM pull_requests WHERE repo = ? AND state = 'open')
  `).run(repo, repo);
}
