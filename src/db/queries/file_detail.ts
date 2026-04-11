import type Database from 'better-sqlite3';
import { getFilePatches } from './pr_patches.js';
import { getFileComments } from './pr_comments.js';

// ── Types ──────────────────────────────────────────────────────────────────

export interface FileDetailPR {
  prNumber: number;
  author: string;
  title: string;
  branch: string;
  lineRange: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  isDraft: boolean;
  reviewStatus: string | null;
  ciStatus: string | null;
  lastPushedAt: number | null;
}

export interface FileDetailConflict {
  severity: string;
  authorA: string;
  authorB: string;
  prA: number;
  prB: number;
  reasons: string[];
}

export interface FileDetailAuthority {
  author: string;
  prCount: number;
  linesChanged: number;
}

export interface FileDetailDecision {
  title: string;
  sourcePR: number;
  sourceAuthor: string | null;
  detectedAt: number;
}

export interface OverlapZone {
  start: number;
  end: number;
  authors: string[];
  prs: number[];
}

export interface WhatIfScenario {
  prNumber: number;
  author: string;
  consequences: string[];
}

export interface CoChangeFile {
  filePath: string;
  hasConflict: boolean;
  prCount: number;
}

export interface FileDetailComment {
  prNumber: number;
  author: string;
  body: string;
  lineNumber: number | null;
  createdAt: number;
}

export interface FileDetailPatch {
  prNumber: number;
  patch: string | null;
  additions: number;
  deletions: number;
}

export interface FileDetail {
  filePath: string;
  status: { level: 'collision' | 'overlap' | 'shared' | 'clear'; label: string };
  whosHere: FileDetailPR[];
  conflicts: FileDetailConflict[];
  overlaps: OverlapZone[];
  whatIf: WhatIfScenario[];
  authority: FileDetailAuthority[];
  changesWith: CoChangeFile[];
  decisions: FileDetailDecision[];
  churn: { count90d: number; lastMergedAt: number | null; lastMergedBy: string | null };
  conflictHistory: number;
  patches: FileDetailPatch[];
  comments: FileDetailComment[];
  recentActivity: Array<{ author: string; prNumber: number; mergedAt: number; additions: number; deletions: number }>;
}

// ── Main ───────────────────────────────────────────────────────────────────

export function getFileDetail(
  db: Database.Database,
  repo: string,
  filePath: string,
): FileDetail {
  const now = Math.floor(Date.now() / 1000);

  // ── 1. Who's Here ──
  const touches = db.prepare(`
    SELECT fti.pr_number, fti.author_login, fti.branch, fti.line_ranges,
           pr.title, pr.is_draft, pr.review_decision, pr.ci_status, pr.last_commit_at
    FROM file_touch_index fti
    JOIN pull_requests pr ON pr.repo = fti.repo AND pr.pr_number = fti.pr_number
    WHERE fti.repo = ? AND fti.file_path = ? AND pr.state = 'open' AND pr.is_stale = 0
  `).all(repo, filePath) as Array<{
    pr_number: number; author_login: string; branch: string;
    line_ranges: string | null; title: string;
    is_draft: number; review_decision: string | null; ci_status: string | null;
    last_commit_at: number | null;
  }>;

  const whosHere: FileDetailPR[] = touches.map(t => {
    const parsed = parseFirstRange(t.line_ranges);
    return {
      prNumber: t.pr_number, author: t.author_login, title: t.title, branch: t.branch,
      lineRange: fmtLineRange(t.line_ranges),
      lineStart: parsed?.start ?? null, lineEnd: parsed?.end ?? null,
      isDraft: t.is_draft === 1, reviewStatus: t.review_decision,
      ciStatus: t.ci_status, lastPushedAt: t.last_commit_at,
    };
  });

  // ── 2. Conflicts ──
  const allConflicts = db.prepare(`
    SELECT severity, author_a, author_b, pr_number_a, pr_number_b, shared_files, reasons
    FROM conflict_alerts WHERE repo = ? AND acknowledged_at IS NULL
  `).all(repo) as Array<{
    severity: string; author_a: string; author_b: string;
    pr_number_a: number; pr_number_b: number; shared_files: string; reasons: string | null;
  }>;

  const conflicts: FileDetailConflict[] = [];
  for (const c of allConflicts) {
    const files: string[] = safeParseArray(c.shared_files);
    if (!files.includes(filePath)) continue;
    conflicts.push({
      severity: c.severity, authorA: c.author_a, authorB: c.author_b,
      prA: c.pr_number_a, prB: c.pr_number_b, reasons: safeParseArray(c.reasons),
    });
  }

  // ── Status ──
  let level: FileDetail['status']['level'] = 'clear';
  let label = 'CLEAR';
  if (conflicts.length > 0) {
    const hasCritHigh = conflicts.some(c => c.severity === 'critical' || c.severity === 'high');
    level = hasCritHigh ? 'collision' : 'overlap';
    label = hasCritHigh ? 'COLLISION RISK' : 'OVERLAP DETECTED';
  } else if (whosHere.length >= 2) {
    level = 'shared'; label = 'SHARED FILE';
  }

  // ── 3. Precise overlaps between PRs ──
  const overlaps: OverlapZone[] = [];
  for (let i = 0; i < whosHere.length; i++) {
    for (let j = i + 1; j < whosHere.length; j++) {
      const a = whosHere[i]!, b = whosHere[j]!;
      if (a.lineStart == null || b.lineStart == null) continue;
      const oStart = Math.max(a.lineStart, b.lineStart);
      const oEnd = Math.min(a.lineEnd!, b.lineEnd!);
      if (oStart <= oEnd) {
        overlaps.push({
          start: oStart, end: oEnd,
          authors: [a.author, b.author], prs: [a.prNumber, b.prNumber],
        });
      }
    }
  }

  // ── 4. What-If merge scenarios ──
  const whatIf: WhatIfScenario[] = [];
  if (whosHere.length >= 2) {
    for (const pr of whosHere) {
      const consequences: string[] = [];
      for (const other of whosHere) {
        if (other.prNumber === pr.prNumber) continue;
        // Check line overlap
        if (pr.lineStart != null && other.lineStart != null) {
          const oStart = Math.max(pr.lineStart, other.lineStart);
          const oEnd = Math.min(pr.lineEnd!, other.lineEnd!);
          if (oStart <= oEnd) {
            const lines = oEnd - oStart + 1;
            consequences.push(`@${other.author}'s #${other.prNumber} needs rebase — ${lines} lines overlap`);
          } else {
            consequences.push(`@${other.author}'s #${other.prNumber} — likely auto-resolves (no line overlap)`);
          }
        } else {
          consequences.push(`@${other.author}'s #${other.prNumber} — may need rebase (line data unavailable)`);
        }
      }
      whatIf.push({ prNumber: pr.prNumber, author: pr.author, consequences });
    }
  }

  // ── 5. Authority ──
  const since90d = now - 90 * 86400;
  const authorityRows = db.prepare(`
    SELECT author_login, COUNT(DISTINCT pr_number) as pr_count,
           SUM(additions + deletions) as lines_changed
    FROM file_history WHERE repo = ? AND file_path = ? AND merged_at > ?
    GROUP BY author_login ORDER BY pr_count DESC, lines_changed DESC LIMIT 3
  `).all(repo, filePath, since90d) as Array<{ author_login: string; pr_count: number; lines_changed: number }>;

  const authority: FileDetailAuthority[] = authorityRows.map(r => ({
    author: r.author_login, prCount: r.pr_count, linesChanged: r.lines_changed,
  }));
  if (authority.length === 0) {
    const fallback = db.prepare(`
      SELECT author_login, COUNT(DISTINCT pr_number) as pr_count,
             SUM(additions + deletions) as lines_changed
      FROM file_touch_index WHERE repo = ? AND file_path = ?
      GROUP BY author_login ORDER BY pr_count DESC LIMIT 3
    `).all(repo, filePath) as Array<{ author_login: string; pr_count: number; lines_changed: number }>;
    for (const a of fallback) authority.push({ author: a.author_login, prCount: a.pr_count, linesChanged: a.lines_changed });
  }

  // ── 6. Changes With (with conflict status) ──
  const coChangeRows = db.prepare(`
    SELECT b.file_path, COUNT(DISTINCT b.pr_number) as pr_count
    FROM file_touch_index a
    JOIN file_touch_index b ON a.repo = b.repo AND a.pr_number = b.pr_number
    WHERE a.repo = ? AND a.file_path = ? AND b.file_path != ?
    GROUP BY b.file_path ORDER BY pr_count DESC LIMIT 12
  `).all(repo, filePath, filePath) as Array<{ file_path: string; pr_count: number }>;

  const conflictFiles = new Set<string>();
  for (const c of allConflicts) {
    for (const f of safeParseArray(c.shared_files)) conflictFiles.add(f);
  }

  const changesWith: CoChangeFile[] = coChangeRows.map(r => ({
    filePath: r.file_path, hasConflict: conflictFiles.has(r.file_path), prCount: r.pr_count,
  }));

  // ── 7. Decisions (all matching, not just one) ──
  const basename = filePath.split('/').pop() ?? filePath;
  const decisionRows = db.prepare(`
    SELECT hd.title, hd.pr_number, hd.detected_at, pr.author_login
    FROM harvested_decisions hd
    LEFT JOIN pull_requests pr ON pr.repo = hd.repo AND pr.pr_number = hd.pr_number
    WHERE hd.repo = ? AND (hd.body LIKE ? OR hd.title LIKE ?)
    ORDER BY hd.detected_at DESC LIMIT 3
  `).all(repo, `%${basename}%`, `%${basename}%`) as Array<{
    title: string; pr_number: number; detected_at: number; author_login: string | null;
  }>;

  const decisions: FileDetailDecision[] = decisionRows.map(r => ({
    title: r.title, sourcePR: r.pr_number, sourceAuthor: r.author_login, detectedAt: r.detected_at,
  }));

  // ── 8. Churn velocity ──
  const churnRow = db.prepare(`
    SELECT COUNT(DISTINCT pr_number) as cnt, MAX(merged_at) as last_at
    FROM file_history WHERE repo = ? AND file_path = ? AND merged_at > ?
  `).get(repo, filePath, since90d) as { cnt: number; last_at: number | null };

  const lastMergedBy = churnRow.last_at ? (db.prepare(`
    SELECT author_login FROM file_history WHERE repo = ? AND file_path = ? AND merged_at = ?
  `).get(repo, filePath, churnRow.last_at) as { author_login: string } | undefined)?.author_login ?? null : null;

  // ── 9. Conflict history (including acknowledged) ──
  const histCount = db.prepare(`
    SELECT COUNT(*) as cnt FROM conflict_alerts
    WHERE repo = ? AND detected_at > ? AND shared_files LIKE ?
  `).get(repo, now - 30 * 86400, `%${filePath}%`) as { cnt: number };

  // ── 10. Patches (actual diff content) ──
  const rawPatches = getFilePatches(db, repo, filePath);
  const patches: FileDetailPatch[] = rawPatches.map(p => ({
    prNumber: p.pr_number, patch: p.patch, additions: p.additions, deletions: p.deletions,
  }));

  // ── 11. Recent activity (merged PRs on this file) ──
  const activityRows = db.prepare(`
    SELECT author_login, pr_number, merged_at, additions, deletions
    FROM file_history
    WHERE repo = ? AND file_path = ? AND merged_at > ?
    ORDER BY merged_at DESC
    LIMIT 8
  `).all(repo, filePath, since90d) as Array<{
    author_login: string; pr_number: number; merged_at: number; additions: number; deletions: number;
  }>;

  const recentActivity = activityRows.map(r => ({
    author: r.author_login, prNumber: r.pr_number, mergedAt: r.merged_at,
    additions: r.additions, deletions: r.deletions,
  }));

  // ── 12. Review comments on this file ──
  const rawComments = getFileComments(db, repo, filePath);
  const comments: FileDetailComment[] = rawComments.map(c => ({
    prNumber: c.pr_number, author: c.author, body: c.body,
    lineNumber: c.line_number, createdAt: c.created_at,
  }));

  return {
    filePath,
    status: { level, label },
    whosHere, conflicts, overlaps, whatIf, authority, changesWith, decisions,
    churn: { count90d: churnRow.cnt, lastMergedAt: churnRow.last_at, lastMergedBy },
    conflictHistory: histCount.cnt,
    patches, comments, recentActivity,
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────

function parseFirstRange(raw: string | null): { start: number; end: number } | null {
  if (!raw) return null;
  try {
    const arr = JSON.parse(raw) as Array<[number, number] | { start: number; end: number }>;
    if (arr.length === 0) return null;
    const r = arr[0]!;
    return Array.isArray(r) ? { start: r[0], end: r[1] } : r;
  } catch { return null; }
}

function fmtLineRange(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const ranges = JSON.parse(raw) as Array<{ start: number; end: number } | [number, number]>;
    return ranges.map(r => Array.isArray(r) ? `L${r[0]}-L${r[1]}` : `L${r.start}-L${r.end}`).join(', ');
  } catch { return null; }
}

function safeParseArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as unknown as string[];
  try { return JSON.parse(raw); } catch { return []; }
}
