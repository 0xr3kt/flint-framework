/**
 * Multi-file rename tool.
 *
 * Uses the code graph for high-confidence renames (exact symbol IDs from call resolution)
 * and regex text search for lower-confidence additional references (strings, comments,
 * docs). Returns a preview of all locations that would change.
 */
import type Database from 'better-sqlite3';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RenameLocation {
  file_path: string;
  line: number;
  column: number;
  text: string;         // The original line with the match
  confidence: 'graph' | 'import' | 'text';
  reason: string;
}

export interface RenamePreview {
  oldName: string;
  newName: string;
  symbolId: string | null;
  locations: RenameLocation[];
  files_affected: number;
  high_confidence_count: number;
  low_confidence_count: number;
}

export interface RenameResult {
  applied: boolean;
  locations_updated: number;
  files_updated: number;
  errors: Array<{ file_path: string; error: string }>;
}

/**
 * Preview a rename — find all references without modifying anything.
 */
export function previewRename(
  db: Database.Database,
  repo: string,
  repoPath: string,
  oldName: string,
  newName: string,
  filePath?: string,
): RenamePreview {
  if (!oldName || !newName || oldName === newName) {
    return {
      oldName, newName, symbolId: null, locations: [],
      files_affected: 0, high_confidence_count: 0, low_confidence_count: 0,
    };
  }

  const locations: RenameLocation[] = [];
  const seen = new Set<string>(); // dedup: "file:line:col"

  // ── Phase 1: Find the target symbol ────────────────────────────────
  let symbolId: string | null = null;
  const query = filePath
    ? `SELECT id, file_path, start_line, kind FROM symbols WHERE repo = ? AND name = ? AND file_path = ? LIMIT 1`
    : `SELECT id, file_path, start_line, kind FROM symbols WHERE repo = ? AND name = ? LIMIT 1`;
  const args = filePath ? [repo, oldName, filePath] : [repo, oldName];
  const target = db.prepare(query).get(...args) as { id: string; file_path: string; start_line: number; kind: string } | undefined;

  if (target) {
    symbolId = target.id;

    // Declaration site (graph confidence)
    locations.push({
      file_path: target.file_path,
      line: target.start_line,
      column: 0,
      text: `${target.kind} ${oldName}`,
      confidence: 'graph',
      reason: 'declaration',
    });
    seen.add(`${target.file_path}:${target.start_line}:0`);
  }

  // ── Phase 2: Graph-based callers (high confidence) ─────────────────
  if (symbolId) {
    const callerRows = db.prepare(`
      SELECT DISTINCT s.file_path, s.start_line, s.name
      FROM symbol_refs sr
      JOIN symbols s ON s.id = sr.source_id
      WHERE sr.repo = ? AND sr.target_id = ? AND sr.type = 'calls'
    `).all(repo, symbolId) as Array<{ file_path: string; start_line: number; name: string }>;

    for (const row of callerRows) {
      const key = `${row.file_path}:${row.start_line}:caller`;
      if (seen.has(key)) continue;
      seen.add(key);

      // Read file to find actual call site line
      try {
        const fileContent = readFileSync(join(repoPath, row.file_path), 'utf-8');
        const lines = fileContent.split('\n');
        // Search for the name within the caller's line range
        const callerInfo = db.prepare(
          'SELECT start_line, end_line FROM symbols WHERE repo = ? AND file_path = ? AND name = ?'
        ).get(repo, row.file_path, row.name) as { start_line: number; end_line: number } | undefined;

        const startL = callerInfo?.start_line ?? row.start_line;
        const endL = callerInfo?.end_line ?? startL + 20;

        for (let i = startL - 1; i < Math.min(endL, lines.length); i++) {
          const line = lines[i];
          const regex = new RegExp(`\\b${escapeRegex(oldName)}\\b`);
          const match = regex.exec(line);
          if (match) {
            const locKey = `${row.file_path}:${i + 1}:${match.index}`;
            if (!seen.has(locKey)) {
              seen.add(locKey);
              locations.push({
                file_path: row.file_path,
                line: i + 1,
                column: match.index,
                text: line.trim().slice(0, 100),
                confidence: 'graph',
                reason: 'call site (graph)',
              });
            }
          }
        }
      } catch { /* skip unreadable files */ }
    }
  }

  // ── Phase 3: Import references (high confidence) ───────────────────
  if (symbolId) {
    const importRows = db.prepare(`
      SELECT DISTINCT importer_path FROM import_map
      WHERE repo = ? AND (local_name = ? OR exported_name = ?)
    `).all(repo, oldName, oldName) as Array<{ importer_path: string }>;

    for (const row of importRows) {
      try {
        const content = readFileSync(join(repoPath, row.importer_path), 'utf-8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          // Look for import statement with this name
          if (/^\s*(import|from|use|require)/.test(line)) {
            const regex = new RegExp(`\\b${escapeRegex(oldName)}\\b`);
            const match = regex.exec(line);
            if (match) {
              const key = `${row.importer_path}:${i + 1}:${match.index}`;
              if (!seen.has(key)) {
                seen.add(key);
                locations.push({
                  file_path: row.importer_path,
                  line: i + 1,
                  column: match.index,
                  text: line.trim().slice(0, 100),
                  confidence: 'import',
                  reason: 'import statement',
                });
              }
            }
          }
        }
      } catch { /* skip */ }
    }
  }

  // ── Phase 4: Text search fallback (lower confidence) ───────────────
  // Scan all indexed files for remaining occurrences
  const allFiles = db.prepare(`
    SELECT DISTINCT file_path FROM symbols WHERE repo = ?
  `).all(repo) as Array<{ file_path: string }>;

  const regex = new RegExp(`\\b${escapeRegex(oldName)}\\b`, 'g');
  for (const { file_path } of allFiles) {
    try {
      const content = readFileSync(join(repoPath, file_path), 'utf-8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let match: RegExpExecArray | null;
        regex.lastIndex = 0;
        while ((match = regex.exec(line)) !== null) {
          const key = `${file_path}:${i + 1}:${match.index}`;
          if (seen.has(key)) continue;
          seen.add(key);

          // Skip if inside a string literal or comment (rough heuristic)
          const before = line.slice(0, match.index);
          const inComment = /\/\//.test(before) || /^\s*[*#]/.test(before);
          const inString = (before.match(/"/g)?.length ?? 0) % 2 === 1
                        || (before.match(/'/g)?.length ?? 0) % 2 === 1
                        || (before.match(/`/g)?.length ?? 0) % 2 === 1;

          locations.push({
            file_path,
            line: i + 1,
            column: match.index,
            text: line.trim().slice(0, 100),
            confidence: 'text',
            reason: inComment ? 'comment' : inString ? 'string literal' : 'text match',
          });
        }
      }
    } catch { /* skip */ }
  }

  const files_affected = new Set(locations.map(l => l.file_path)).size;
  const high_confidence_count = locations.filter(l => l.confidence === 'graph' || l.confidence === 'import').length;
  const low_confidence_count = locations.filter(l => l.confidence === 'text').length;

  return {
    oldName, newName, symbolId, locations,
    files_affected, high_confidence_count, low_confidence_count,
  };
}

/**
 * Apply a rename using a preview. Only updates files for locations with the specified
 * confidence level or higher.
 */
export function applyRename(
  repoPath: string,
  preview: RenamePreview,
  minConfidence: 'graph' | 'import' | 'text' = 'import',
): RenameResult {
  const confidenceRank = { graph: 3, import: 2, text: 1 };
  const minRank = confidenceRank[minConfidence];

  const locationsByFile = new Map<string, RenameLocation[]>();
  for (const loc of preview.locations) {
    if (confidenceRank[loc.confidence] < minRank) continue;
    const existing = locationsByFile.get(loc.file_path) ?? [];
    existing.push(loc);
    locationsByFile.set(loc.file_path, existing);
  }

  const errors: Array<{ file_path: string; error: string }> = [];
  let locations_updated = 0;
  let files_updated = 0;

  for (const [file_path, locs] of locationsByFile) {
    try {
      const fullPath = join(repoPath, file_path);
      const content = readFileSync(fullPath, 'utf-8');
      const regex = new RegExp(`\\b${escapeRegex(preview.oldName)}\\b`, 'g');
      const lines = content.split('\n');

      // Build a set of (line, column) positions we want to rewrite
      const targetsByLine = new Map<number, Set<number>>();
      for (const loc of locs) {
        if (!targetsByLine.has(loc.line - 1)) targetsByLine.set(loc.line - 1, new Set());
        targetsByLine.get(loc.line - 1)!.add(loc.column);
      }

      let fileChanged = false;
      for (let i = 0; i < lines.length; i++) {
        const targets = targetsByLine.get(i);
        if (!targets) continue;
        const newLine = lines[i].replace(regex, (match, offset) => {
          if (targets.has(offset)) {
            locations_updated++;
            fileChanged = true;
            return preview.newName;
          }
          return match;
        });
        lines[i] = newLine;
      }

      if (fileChanged) {
        writeFileSync(fullPath, lines.join('\n'), 'utf-8');
        files_updated++;
      }
    } catch (err) {
      errors.push({ file_path, error: (err as Error).message });
    }
  }

  return { applied: true, locations_updated, files_updated, errors };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
