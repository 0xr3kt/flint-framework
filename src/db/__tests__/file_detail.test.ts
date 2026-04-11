import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFileDetail } from '../queries/file_detail.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function createDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  const schema = readFileSync(join(__dirname, '..', 'schema.sql'), 'utf-8');
  const stmts = schema.split(';')
    .map(s => s.split('\n').filter(l => !l.trimStart().startsWith('--')).join('\n').trim())
    .filter(s => s.length > 0 && !s.toUpperCase().startsWith('PRAGMA'));
  for (const stmt of stmts) db.exec(stmt + ';');
  const colMigrations = [
    'ALTER TABLE file_touch_index ADD COLUMN line_ranges TEXT DEFAULT NULL',
    'ALTER TABLE pull_requests ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE pull_requests ADD COLUMN review_decision TEXT DEFAULT NULL',
    'ALTER TABLE pull_requests ADD COLUMN ci_status TEXT DEFAULT NULL',
    'ALTER TABLE pull_requests ADD COLUMN approvals_count INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE conflict_alerts ADD COLUMN reasons TEXT DEFAULT '[]'",
  ];
  for (const sql of colMigrations) { try { db.exec(sql); } catch { /* */ } }
  return db;
}

const REPO = 'test/repo';
const now = Math.floor(Date.now() / 1000);

function seedPR(db: Database.Database, pr: number, author: string, branch: string, opts: {
  draft?: boolean; review?: string | null; ci?: string | null; lastCommit?: number;
} = {}) {
  db.prepare(`INSERT OR REPLACE INTO pull_requests
    (repo, pr_number, author_login, title, head_branch, base_branch, head_repo, state,
     last_commit_at, activity_score, is_stale, updated_at, is_draft, review_decision, ci_status, approvals_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, 1.0, 0, ?, ?, ?, ?, 0)
  `).run(REPO, pr, author, `PR #${pr} by ${author}`, branch, 'main', REPO,
    opts.lastCommit ?? now, now, opts.draft ? 1 : 0, opts.review ?? null, opts.ci ?? null);
}

function seedTouch(db: Database.Database, file: string, pr: number, author: string, branch: string, ranges?: Array<[number, number]>) {
  db.prepare(`INSERT OR REPLACE INTO file_touch_index
    (file_path, repo, branch, pr_number, author_login, additions, deletions, updated_at, line_ranges)
    VALUES (?, ?, ?, ?, ?, 10, 5, ?, ?)
  `).run(file, REPO, branch, pr, author, now, ranges ? JSON.stringify(ranges) : null);
}

function seedConflict(db: Database.Database, id: string, prA: number, prB: number, authorA: string, authorB: string, files: string[], severity: string, reasons: string[] = []) {
  db.prepare(`INSERT OR REPLACE INTO conflict_alerts
    (id, repo, branch_a, branch_b, pr_number_a, pr_number_b, author_a, author_b,
     shared_files, severity, reasons, detected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, REPO, `branch-${prA}`, `branch-${prB}`, prA, prB, authorA, authorB,
    JSON.stringify(files), severity, JSON.stringify(reasons), now);
}

function seedPatch(db: Database.Database, pr: number, file: string, patch: string) {
  db.prepare(`INSERT OR REPLACE INTO pr_file_patches
    (repo, pr_number, file_path, patch, additions, deletions, updated_at)
    VALUES (?, ?, ?, ?, 10, 5, ?)
  `).run(REPO, pr, file, patch, now);
}

function seedComment(db: Database.Database, pr: number, file: string, author: string, body: string, line: number | null) {
  const id = `cmt-${Math.random().toString(36).slice(2, 8)}`;
  db.prepare(`INSERT OR REPLACE INTO pr_review_comments
    (id, repo, pr_number, comment_id, author, body, file_path, line_number, side, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RIGHT', ?, ?)
  `).run(id, REPO, pr, Math.floor(Math.random() * 100000), author, body, file, line, now, now);
}

// ════════════════════════════════════════════════════════════════════════════

describe('getFileDetail', () => {
  let db: Database.Database;
  beforeEach(() => { db = createDb(); });

  // ── Basic functionality ──

  it('returns CLEAR for file with no PRs', () => {
    const result = getFileDetail(db, REPO, 'src/nothing.ts');
    expect(result.status.level).toBe('clear');
    expect(result.whosHere).toHaveLength(0);
    expect(result.conflicts).toHaveLength(0);
    expect(result.patches).toHaveLength(0);
    expect(result.comments).toHaveLength(0);
  });

  it('returns CLEAR for file with 1 PR and no conflicts', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 50]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.status.level).toBe('clear');
    expect(result.whosHere).toHaveLength(1);
    expect(result.whosHere[0]!.author).toBe('alice');
  });

  it('returns SHARED when 2+ PRs touch file but no conflict', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 50]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[100, 150]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.status.level).toBe('shared');
    expect(result.whosHere).toHaveLength(2);
  });

  it('returns COLLISION for file with critical/high conflict', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 80]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[50, 120]]);
    seedConflict(db, 'c1', 1, 2, 'alice', 'bob', ['src/foo.ts'], 'critical', ['line overlap']);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.status.level).toBe('collision');
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]!.severity).toBe('critical');
  });

  // ── Overlap precision ──

  it('computes precise overlap zones', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 80]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[50, 120]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.overlaps).toHaveLength(1);
    expect(result.overlaps[0]!.start).toBe(50);
    expect(result.overlaps[0]!.end).toBe(80);
    expect(result.overlaps[0]!.authors).toEqual(['alice', 'bob']);
  });

  it('returns no overlaps when ranges dont intersect', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 50]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[100, 200]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.overlaps).toHaveLength(0);
  });

  it('handles 3-way overlaps (3 devs on same file)', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedPR(db, 3, 'charlie', 'feat-c');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 100]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[50, 150]]);
    seedTouch(db, 'src/foo.ts', 3, 'charlie', 'feat-c', [[80, 200]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    // 3 pairs: alice∩bob, alice∩charlie, bob∩charlie
    expect(result.overlaps).toHaveLength(3);
    const aliceBob = result.overlaps.find(o => o.authors.includes('alice') && o.authors.includes('bob'))!;
    expect(aliceBob.start).toBe(50);
    expect(aliceBob.end).toBe(100);
    const bobCharlie = result.overlaps.find(o => o.authors.includes('bob') && o.authors.includes('charlie'))!;
    expect(bobCharlie.start).toBe(80);
    expect(bobCharlie.end).toBe(150);
  });

  // ── What-If scenarios ──

  it('generates what-if scenarios for overlapping PRs', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 80]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[50, 120]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.whatIf).toHaveLength(2);
    const aliceScenario = result.whatIf.find(w => w.prNumber === 1)!;
    expect(aliceScenario.consequences[0]).toContain('bob');
    expect(aliceScenario.consequences[0]).toContain('rebase');
    expect(aliceScenario.consequences[0]).toContain('31 lines');
  });

  it('reports auto-resolve for non-overlapping PRs', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 50]]);
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b', [[200, 300]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.whatIf).toHaveLength(2);
    expect(result.whatIf[0]!.consequences[0]).toContain('auto-resolves');
  });

  it('generates no what-if for single PR', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 50]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.whatIf).toHaveLength(0);
  });

  // ── Patches ──

  it('returns patches for file', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedPatch(db, 1, 'src/foo.ts', '@@ -1,5 +1,10 @@\n+new line\n context');
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]!.patch).toContain('+new line');
  });

  it('returns empty patches when none stored', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.patches).toHaveLength(0);
  });

  it('returns patches from multiple PRs', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b');
    seedPatch(db, 1, 'src/foo.ts', '+alice change');
    seedPatch(db, 2, 'src/foo.ts', '+bob change');
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.patches).toHaveLength(2);
  });

  // ── Comments ──

  it('returns review comments for file', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedComment(db, 1, 'src/foo.ts', 'lostboi', 'Handle token refresh edge case', 67);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]!.author).toBe('lostboi');
    expect(result.comments[0]!.body).toContain('token refresh');
    expect(result.comments[0]!.lineNumber).toBe(67);
  });

  it('returns comments from multiple PRs sorted by recency', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'bob', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 2, 'bob', 'feat-b');
    seedComment(db, 1, 'src/foo.ts', 'lostboi', 'Comment on alice PR', 10);
    seedComment(db, 2, 'src/foo.ts', 'charlie', 'Comment on bob PR', 20);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.comments).toHaveLength(2);
  });

  it('does not return comments for closed PRs', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedComment(db, 1, 'src/foo.ts', 'lostboi', 'Old comment', 10);
    // Close the PR
    db.prepare("UPDATE pull_requests SET state = 'closed' WHERE pr_number = 1 AND repo = ?").run(REPO);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.comments).toHaveLength(0);
  });

  // ── Edge cases / breaking points ──

  it('handles file with NULL line_ranges gracefully', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a'); // no ranges
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.whosHere[0]!.lineStart).toBeNull();
    expect(result.overlaps).toHaveLength(0);
    expect(result.whatIf).toHaveLength(0);
  });

  it('handles empty patch string', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedPatch(db, 1, 'src/foo.ts', '');
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]!.patch).toBe('');
  });

  it('handles NULL patch (binary file)', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/image.png', 1, 'alice', 'feat-a');
    db.prepare(`INSERT INTO pr_file_patches (repo, pr_number, file_path, patch, additions, deletions, updated_at)
      VALUES (?, 1, 'src/image.png', NULL, 0, 0, ?)`).run(REPO, now);
    const result = getFileDetail(db, REPO, 'src/image.png');
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]!.patch).toBeNull();
  });

  it('handles comment with NULL line_number (file-level comment)', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedComment(db, 1, 'src/foo.ts', 'lostboi', 'General file feedback', null);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]!.lineNumber).toBeNull();
  });

  it('handles very large patch (>10KB)', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/big.ts', 1, 'alice', 'feat-a');
    const bigPatch = '@@ -1,5 +1,5000 @@\n' + Array.from({ length: 5000 }, (_, i) => `+line ${i}`).join('\n');
    seedPatch(db, 1, 'src/big.ts', bigPatch);
    const result = getFileDetail(db, REPO, 'src/big.ts');
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]!.patch!.length).toBeGreaterThan(10000);
  });

  it('handles stale PR (excluded from results)', () => {
    db.prepare(`INSERT INTO pull_requests
      (repo, pr_number, author_login, title, head_branch, base_branch, head_repo, state,
       activity_score, is_stale, updated_at, is_draft, approvals_count)
      VALUES (?, 99, 'old', 'Stale PR', 'old-branch', 'main', ?, 'open', 0.05, 1, ?, 0, 0)
    `).run(REPO, REPO, now);
    seedTouch(db, 'src/foo.ts', 99, 'old', 'old-branch', [[1, 500]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.whosHere).toHaveLength(0); // stale PR excluded
  });

  it('handles unicode in comment body', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedComment(db, 1, 'src/foo.ts', 'lostboi', 'Use Argon2id → better than bcrypt. See: https://example.com/áéíóú 🔒', 10);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.comments[0]!.body).toContain('Argon2id');
    expect(result.comments[0]!.body).toContain('🔒');
  });

  it('handles same author on 2 PRs touching same file', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedPR(db, 2, 'alice', 'feat-b');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a', [[10, 50]]);
    seedTouch(db, 'src/foo.ts', 2, 'alice', 'feat-b', [[30, 80]]);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.whosHere).toHaveLength(2);
    // Self-overlap should still be computed
    expect(result.overlaps).toHaveLength(1);
    expect(result.overlaps[0]!.start).toBe(30);
    expect(result.overlaps[0]!.end).toBe(50);
  });

  it('handles patch with special characters (regex, quotes)', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/foo.ts', 1, 'alice', 'feat-a');
    seedPatch(db, 1, 'src/foo.ts', `@@ -1,3 +1,3 @@\n-const re = /^[a-z]+$/;\n+const re = /^[a-zA-Z0-9_\\-]+$/;\n context`);
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    expect(result.patches[0]!.patch).toContain('\\-]+$/');
  });

  // ── Authority edge cases ──

  it('falls back to file_touch_index authors when no file_history', () => {
    seedPR(db, 1, 'alice', 'feat-a');
    seedTouch(db, 'src/new.ts', 1, 'alice', 'feat-a');
    // No file_history entries
    const result = getFileDetail(db, REPO, 'src/new.ts');
    expect(result.authority).toHaveLength(1);
    expect(result.authority[0]!.author).toBe('alice');
  });

  // ── Conflict history ──

  it('counts acknowledged conflicts in history', () => {
    seedConflict(db, 'old1', 1, 2, 'a', 'b', ['src/foo.ts'], 'low');
    db.prepare("UPDATE conflict_alerts SET acknowledged_at = ? WHERE id = 'old1'").run(now);
    seedConflict(db, 'old2', 3, 4, 'c', 'd', ['src/foo.ts'], 'medium');
    const result = getFileDetail(db, REPO, 'src/foo.ts');
    // Both should count in history (acknowledged + active)
    expect(result.conflictHistory).toBe(2);
  });
});
