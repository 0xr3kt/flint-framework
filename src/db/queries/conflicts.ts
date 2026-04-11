import type Database from 'better-sqlite3';
import type { ConflictAlert, ConflictDetectionResult } from '../../types.js';
import { nanoid } from 'nanoid';

// Files that always score higher regardless of overlap size
const CRITICAL_FILE_PATTERN = /(schema\.sql|migration|\.lock$|package\.json$)/i;
const HIGH_FILE_PATTERN = /(config|env|tsconfig|\.json$)/i;

interface LineRange { start: number; end: number }

function parseRanges(raw: string | null | undefined): LineRange[] {
  if (!raw) return [];
  try { return JSON.parse(raw) as LineRange[]; } catch { return []; }
}

/** Returns true if the two range arrays have any overlapping lines. */
function rangesOverlap(a: LineRange[], b: LineRange[]): boolean {
  if (a.length === 0 || b.length === 0) return true; // no data → assume overlap (conservative)
  for (const ra of a) {
    for (const rb of b) {
      if (ra.start <= rb.end && ra.end >= rb.start) return true;
    }
  }
  return false;
}

interface PRReadiness {
  is_draft: number;
  review_decision: string | null;
  ci_status: string | null;
  approvals_count: number;
}

function isApprovedAndGreen(pr: PRReadiness): boolean {
  return pr.review_decision === 'APPROVED' && pr.ci_status === 'success';
}

function classifySeverity(
  sharedFiles: string[],
  totalChanges: number,
  prA: PRReadiness,
  prB: PRReadiness,
  reasons: string[]
): ConflictAlert['severity'] {
  let score = 0;

  // File criticality
  const hasCriticalFile = sharedFiles.some(f => CRITICAL_FILE_PATTERN.test(f));
  const hasHighFile = sharedFiles.some(f => HIGH_FILE_PATTERN.test(f));

  if (hasCriticalFile) {
    score += 3;
    reasons.push(`touches critical file(s): ${sharedFiles.filter(f => CRITICAL_FILE_PATTERN.test(f)).join(', ')}`);
  } else if (hasHighFile) {
    score += 2;
    reasons.push(`touches high-risk config file(s)`);
  }

  // File count
  if (sharedFiles.length > 4) {
    score += 2;
    reasons.push(`${sharedFiles.length} shared files`);
  } else if (sharedFiles.length > 1) {
    score += 1;
    reasons.push(`${sharedFiles.length} shared files`);
  }

  // Change volume
  if (totalChanges > 200) {
    score += 1;
    reasons.push(`high change volume (${totalChanges} lines)`);
  }

  // Readiness — one PR about to merge = more urgent
  const aReady = isApprovedAndGreen(prA);
  const bReady = isApprovedAndGreen(prB);
  if (aReady || bReady) {
    score += 2;
    reasons.push(`${aReady && bReady ? 'both PRs' : 'one PR'} approved + CI green (likely merging soon)`);
  }

  // Draft penalty — drafts are less urgent
  const aDraft = prA.is_draft === 1;
  const bDraft = prB.is_draft === 1;
  if (aDraft && bDraft) {
    score = Math.max(0, score - 2);
    reasons.push('both PRs are drafts');
  } else if (aDraft || bDraft) {
    score = Math.max(0, score - 1);
    reasons.push(`${aDraft ? 'PR A' : 'PR B'} is a draft`);
  }

  if (score >= 4) return 'critical';
  if (score >= 2) return 'high';
  if (score >= 1) return 'medium';
  return 'low';
}

interface RawConflictRow {
  branch_a: string;
  branch_b: string;
  pr_number_a: number;
  pr_number_b: number;
  author_a: string;
  author_b: string;
  shared_count: number;
  shared_files_json: string;
  total_changes: number;
  line_ranges_a_json: string | null;
  line_ranges_b_json: string | null;
  is_draft_a: number;
  review_decision_a: string | null;
  ci_status_a: string | null;
  approvals_count_a: number;
  is_draft_b: number;
  review_decision_b: string | null;
  ci_status_b: string | null;
  approvals_count_b: number;
}

export function detectConflicts(db: Database.Database, repo: string): ConflictDetectionResult[] {
  // Get stacked PR pairs to exclude
  const stackedPairs = new Set<string>();
  const relationships = db.prepare(
    'SELECT parent_pr, child_pr FROM pr_relationships WHERE repo = ?'
  ).all(repo) as Array<{ parent_pr: number; child_pr: number }>;
  for (const r of relationships) {
    stackedPairs.add(`${r.parent_pr}:${r.child_pr}`);
    stackedPairs.add(`${r.child_pr}:${r.parent_pr}`);
  }

  // Self-join with readiness data
  const rows = db.prepare(`
    SELECT
      a.branch AS branch_a,
      b.branch AS branch_b,
      a.pr_number AS pr_number_a,
      b.pr_number AS pr_number_b,
      a.author_login AS author_a,
      b.author_login AS author_b,
      COUNT(*) AS shared_count,
      json_group_array(a.file_path) AS shared_files_json,
      SUM(a.additions + a.deletions + b.additions + b.deletions) AS total_changes,
      json_group_array(a.line_ranges) AS line_ranges_a_json,
      json_group_array(b.line_ranges) AS line_ranges_b_json,
      pa.is_draft AS is_draft_a,
      pa.review_decision AS review_decision_a,
      pa.ci_status AS ci_status_a,
      pa.approvals_count AS approvals_count_a,
      pb.is_draft AS is_draft_b,
      pb.review_decision AS review_decision_b,
      pb.ci_status AS ci_status_b,
      pb.approvals_count AS approvals_count_b
    FROM file_touch_index a
    JOIN file_touch_index b
      ON a.file_path = b.file_path
      AND a.repo = b.repo
      AND a.branch < b.branch
    JOIN pull_requests pa ON pa.repo = a.repo AND pa.pr_number = a.pr_number
      AND pa.is_stale = 0 AND pa.state = 'open'
    JOIN pull_requests pb ON pb.repo = b.repo AND pb.pr_number = b.pr_number
      AND pb.is_stale = 0 AND pb.state = 'open'
    WHERE a.repo = ? AND a.pr_number != b.pr_number
    GROUP BY a.branch, b.branch
    HAVING shared_count > 0
  `).all(repo) as RawConflictRow[];

  const results: ConflictDetectionResult[] = [];

  for (const row of rows) {
    const key = `${row.pr_number_a}:${row.pr_number_b}`;
    if (stackedPairs.has(key)) continue;

    const allFiles = JSON.parse(row.shared_files_json) as string[];
    const allLineRangesA = JSON.parse(row.line_ranges_a_json ?? '[]') as (string | null)[];
    const allLineRangesB = JSON.parse(row.line_ranges_b_json ?? '[]') as (string | null)[];

    // For each shared file, check if line ranges actually overlap
    const conflictingFiles: string[] = [];
    for (let i = 0; i < allFiles.length; i++) {
      const file = allFiles[i]!;
      const rangesA = parseRanges(allLineRangesA[i]);
      const rangesB = parseRanges(allLineRangesB[i]);
      if (rangesOverlap(rangesA, rangesB)) {
        conflictingFiles.push(file);
      }
    }

    if (conflictingFiles.length === 0) continue; // hunk-level check: no real overlap

    const prA: PRReadiness = {
      is_draft: row.is_draft_a ?? 0,
      review_decision: row.review_decision_a,
      ci_status: row.ci_status_a,
      approvals_count: row.approvals_count_a ?? 0,
    };
    const prB: PRReadiness = {
      is_draft: row.is_draft_b ?? 0,
      review_decision: row.review_decision_b,
      ci_status: row.ci_status_b,
      approvals_count: row.approvals_count_b ?? 0,
    };

    const reasons: string[] = [];
    const severity = classifySeverity(conflictingFiles, row.total_changes, prA, prB, reasons);

    results.push({
      branch_a: row.branch_a,
      branch_b: row.branch_b,
      pr_number_a: row.pr_number_a,
      pr_number_b: row.pr_number_b,
      author_a: row.author_a,
      author_b: row.author_b,
      shared_files: conflictingFiles,
      severity,
      reasons,
    });
  }

  return results;
}

export function upsertConflictAlert(db: Database.Database, conflict: Omit<ConflictAlert, 'id'>): string {
  const existing = db.prepare(`
    SELECT id FROM conflict_alerts
    WHERE repo = ? AND branch_a = ? AND branch_b = ? AND acknowledged_at IS NULL
  `).get(conflict.repo, conflict.branch_a, conflict.branch_b) as { id: string } | undefined;

  if (existing) {
    db.prepare(`
      UPDATE conflict_alerts SET severity = ?, shared_files = ?, reasons = ?, detected_at = ?
      WHERE id = ?
    `).run(conflict.severity, JSON.stringify(conflict.shared_files), JSON.stringify(conflict.reasons ?? []), conflict.detected_at, existing.id);
    return existing.id;
  }

  const id = nanoid(8);
  db.prepare(`
    INSERT INTO conflict_alerts
      (id, repo, branch_a, branch_b, pr_number_a, pr_number_b, author_a, author_b, shared_files, severity, reasons, detected_at, acknowledged_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    id, conflict.repo, conflict.branch_a, conflict.branch_b,
    conflict.pr_number_a, conflict.pr_number_b,
    conflict.author_a, conflict.author_b,
    JSON.stringify(conflict.shared_files),
    conflict.severity,
    JSON.stringify(conflict.reasons ?? []),
    conflict.detected_at
  );
  return id;
}

export function getOpenConflicts(db: Database.Database, repo: string): ConflictAlert[] {
  const rows = db.prepare(
    'SELECT * FROM conflict_alerts WHERE repo = ? AND acknowledged_at IS NULL ORDER BY detected_at DESC'
  ).all(repo) as Array<Omit<ConflictAlert, 'shared_files' | 'reasons'> & { shared_files: string; reasons?: string }>;

  return rows.map(r => ({
    ...r,
    shared_files: JSON.parse(r.shared_files) as string[],
    reasons: r.reasons ? JSON.parse(r.reasons) as string[] : [],
  }));
}

export function acknowledgeConflict(db: Database.Database, id: string): void {
  db.prepare('UPDATE conflict_alerts SET acknowledged_at = ? WHERE id = ?')
    .run(Math.floor(Date.now() / 1000), id);
}

export function clearStaleConflicts(db: Database.Database, repo: string): void {
  // Remove conflicts where one or both branches no longer have open PRs
  db.prepare(`
    DELETE FROM conflict_alerts
    WHERE repo = ? AND acknowledged_at IS NULL AND (
      branch_a NOT IN (SELECT head_branch FROM pull_requests WHERE repo = ? AND state = 'open')
      OR branch_b NOT IN (SELECT head_branch FROM pull_requests WHERE repo = ? AND state = 'open')
    )
  `).run(repo, repo, repo);
}

export function clearConflictsForRepo(db: Database.Database, repo: string): void {
  db.prepare('DELETE FROM conflict_alerts WHERE repo = ?').run(repo);
}
