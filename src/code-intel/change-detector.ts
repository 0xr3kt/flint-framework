import type Database from 'better-sqlite3';
import type { ChangedSymbol, SymbolConflict, RiskLevel } from './types.js';
import { getCallersOf } from './storage.js';

/**
 * Find symbols that overlap with changed line ranges (hunks).
 */
export function detectChangedSymbols(
  db: Database.Database,
  repo: string,
  hunks: Array<{ filePath: string; startLine: number; endLine: number }>,
): ChangedSymbol[] {
  const results: ChangedSymbol[] = [];

  const stmt = db.prepare(`
    SELECT id, name, kind, file_path, start_line, end_line
    FROM symbols
    WHERE repo = ? AND file_path = ? AND start_line <= ? AND end_line >= ?
  `);

  for (const hunk of hunks) {
    const rows = stmt.all(repo, hunk.filePath, hunk.endLine, hunk.startLine) as Array<{
      id: string; name: string; kind: string; file_path: string; start_line: number; end_line: number;
    }>;

    for (const row of rows) {
      results.push({
        id: row.id,
        name: row.name,
        kind: row.kind as any,
        filePath: row.file_path,
        startLine: row.start_line,
        endLine: row.end_line,
        overlapStart: Math.max(row.start_line, hunk.startLine),
        overlapEnd: Math.min(row.end_line, hunk.endLine),
      });
    }
  }

  // Deduplicate (same symbol may be hit by multiple hunks)
  const seen = new Set<string>();
  return results.filter(r => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
}

/**
 * Detect symbol-level conflicts: symbols being edited by 2+ PRs.
 * This is the FUSION query — combining code intelligence with team activity.
 */
export function detectSymbolConflicts(
  db: Database.Database,
  repo: string,
  filePath: string,
): SymbolConflict[] {
  // Find all symbols in this file
  const symbols = db.prepare(
    'SELECT id, name, kind, start_line, end_line FROM symbols WHERE repo = ? AND file_path = ? ORDER BY start_line'
  ).all(repo, filePath) as Array<{
    id: string; name: string; kind: string; start_line: number; end_line: number;
  }>;

  if (symbols.length === 0) return [];

  // Find all active PR file touches with line ranges
  const prTouches = db.prepare(`
    SELECT fti.pr_number, fti.author_login, fti.line_ranges, pr.review_decision, pr.is_draft
    FROM file_touch_index fti
    JOIN pull_requests pr ON pr.repo = fti.repo AND pr.pr_number = fti.pr_number
    WHERE fti.repo = ? AND fti.file_path = ? AND pr.state = 'open' AND pr.is_stale = 0
  `).all(repo, filePath) as Array<{
    pr_number: number; author_login: string; line_ranges: string | null;
    review_decision: string | null; is_draft: number;
  }>;

  if (prTouches.length < 2) return []; // Need 2+ PRs for a conflict

  const conflicts: SymbolConflict[] = [];

  for (const sym of symbols) {
    // Find which PRs touch this symbol's line range
    const touchingPRs: Array<{ prNumber: number; author: string; status: string | null; isDraft: boolean }> = [];

    for (const pr of prTouches) {
      const ranges = parseLineRanges(pr.line_ranges);
      const overlaps = ranges.some(r => r.start <= sym.end_line && r.end >= sym.start_line);
      if (overlaps) {
        touchingPRs.push({
          prNumber: pr.pr_number,
          author: pr.author_login,
          status: pr.review_decision,
          isDraft: pr.is_draft === 1,
        });
      }
    }

    if (touchingPRs.length >= 2) {
      // Symbol conflict detected!
      const callers = getCallersOf(db, sym.id, 5);
      const callerCount = (db.prepare(
        "SELECT COUNT(*) as cnt FROM symbol_refs WHERE target_id = ? AND type = 'calls'"
      ).get(sym.id) as { cnt: number }).cnt;

      let risk: RiskLevel = 'LOW';
      if (callerCount >= 15) risk = 'CRITICAL';
      else if (callerCount >= 5) risk = 'HIGH';
      else if (callerCount >= 2) risk = 'MEDIUM';

      conflicts.push({
        symbolId: sym.id,
        symbolName: sym.name,
        symbolKind: sym.kind as any,
        line: sym.start_line,
        editedBy: touchingPRs,
        upstreamCallers: callerCount,
        topCallers: callers,
        risk,
      });
    }
  }

  return conflicts;
}

function parseLineRanges(raw: string | null): Array<{ start: number; end: number }> {
  if (!raw) return [{ start: 0, end: 999999 }]; // no range data → assume whole file
  try {
    const arr = JSON.parse(raw) as Array<[number, number] | { start: number; end: number }>;
    return arr.map(r => Array.isArray(r) ? { start: r[0], end: r[1] } : r);
  } catch {
    return [{ start: 0, end: 999999 }];
  }
}
