import type Database from 'better-sqlite3';
import { getFileDetail } from '../db/queries/file_detail.js';
import type { FileDetail } from '../db/queries/file_detail.js';
import { getFileSymbols, getCallerCount } from './storage.js';
import { detectSymbolConflicts } from './change-detector.js';
import type { SymbolConflict } from './types.js';

export interface FileIntelligence extends FileDetail {
  codeIntelAvailable: boolean;
  symbols: Array<{
    name: string;
    kind: string;
    startLine: number;
    endLine: number;
    isExported: boolean;
    callerCount: number;
    editedBy: Array<{ prNumber: number; author: string; status: string | null }>;
  }>;
  symbolConflicts: SymbolConflict[];
}

/**
 * Get file intelligence — merges team activity data with code intelligence.
 * Gracefully degrades if code-intel index doesn't exist.
 */
export function getFileIntelligence(
  db: Database.Database,
  repo: string,
  filePath: string,
): FileIntelligence {
  // Get existing team data
  const teamData = getFileDetail(db, repo, filePath);

  // Check if code-intel is available
  const hasIndex = db.prepare(
    'SELECT COUNT(*) as cnt FROM file_index WHERE repo = ?'
  ).get(repo) as { cnt: number };

  if (hasIndex.cnt === 0) {
    return {
      ...teamData,
      codeIntelAvailable: false,
      symbols: [],
      symbolConflicts: [],
    };
  }

  // Get symbols for this file
  const rawSymbols = getFileSymbols(db, repo, filePath);

  // For each symbol, find which PRs are editing it
  const prTouches = db.prepare(`
    SELECT fti.pr_number, fti.author_login, fti.line_ranges, pr.review_decision
    FROM file_touch_index fti
    JOIN pull_requests pr ON pr.repo = fti.repo AND pr.pr_number = fti.pr_number
    WHERE fti.repo = ? AND fti.file_path = ? AND pr.state = 'open' AND pr.is_stale = 0
  `).all(repo, filePath) as Array<{
    pr_number: number; author_login: string; line_ranges: string | null; review_decision: string | null;
  }>;

  const symbols = rawSymbols.map(sym => {
    const callerCount = getCallerCount(db, sym.id);

    // Which PRs touch this symbol's lines?
    const editedBy: Array<{ prNumber: number; author: string; status: string | null }> = [];
    for (const pr of prTouches) {
      const ranges = parseRanges(pr.line_ranges);
      if (ranges.some(r => r.start <= (sym as any).end_line && r.end >= (sym as any).start_line)) {
        editedBy.push({ prNumber: pr.pr_number, author: pr.author_login, status: pr.review_decision });
      }
    }

    return {
      name: sym.name,
      kind: sym.kind,
      startLine: (sym as any).start_line,
      endLine: (sym as any).end_line,
      isExported: !!(sym as any).is_exported,
      callerCount,
      editedBy,
    };
  });

  // Detect symbol-level conflicts
  const symbolConflicts = detectSymbolConflicts(db, repo, filePath);

  return {
    ...teamData,
    codeIntelAvailable: true,
    symbols,
    symbolConflicts,
  };
}

function parseRanges(raw: string | null): Array<{ start: number; end: number }> {
  if (!raw) return [{ start: 0, end: 999999 }];
  try {
    const arr = JSON.parse(raw) as Array<[number, number] | { start: number; end: number }>;
    return arr.map(r => Array.isArray(r) ? { start: r[0], end: r[1] } : r);
  } catch { return [{ start: 0, end: 999999 }]; }
}
