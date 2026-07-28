/**
 * High-level code intelligence queries.
 * These wrap the low-level storage functions into user-facing features.
 */
import type Database from 'better-sqlite3';
import { getImpact, findSymbolByName } from './impact.js';
import { getCallersOf, getFileSymbols, getCallerCount } from './storage.js';
import type { SymbolInfo, ImpactResult } from './types.js';

// ── Symbol Search (fuzzy) ────────────────────────────────────────────────────

export interface SearchResult {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  is_exported: number;
  caller_count: number;
}

export function searchSymbols(
  db: Database.Database, repo: string, query: string, limit = 30,
): SearchResult[] {
  const q = `%${query}%`;
  const rows = db.prepare(`
    SELECT s.id, s.name, s.kind, s.file_path, s.start_line, s.end_line, s.is_exported,
           (SELECT COUNT(*) FROM symbol_refs r WHERE r.target_id = s.id AND r.type = 'calls') as caller_count
    FROM symbols s
    WHERE s.repo = ? AND s.name LIKE ? AND s.kind NOT IN ('file', 'folder')
    ORDER BY
      CASE WHEN s.name = ? THEN 0 WHEN s.name LIKE ? THEN 1 ELSE 2 END,
      caller_count DESC,
      s.is_exported DESC
    LIMIT ?
  `).all(repo, q, query, `${query}%`, limit) as SearchResult[];
  return rows;
}

// ── Call Tree (downstream trace) ─────────────────────────────────────────────

export interface CallTreeNode {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  depth: number;
  children: CallTreeNode[];
}

export function getCallTree(
  db: Database.Database, repo: string, symbolId: string, maxDepth = 4,
): CallTreeNode | null {
  const sym = db.prepare('SELECT id, name, kind, file_path AS filePath, start_line AS startLine, end_line AS endLine FROM symbols WHERE id = ?').get(symbolId) as SymbolInfo | undefined;
  if (!sym) return null;

  const visited = new Set<string>([symbolId]);

  function buildTree(id: string, depth: number): CallTreeNode {
    const s = db.prepare('SELECT id, name, kind, file_path AS filePath, start_line AS startLine, end_line AS endLine FROM symbols WHERE id = ?').get(id) as SymbolInfo;
    const node: CallTreeNode = {
      id, name: s?.name ?? '?', kind: s?.kind ?? '?',
      file_path: s?.filePath ?? '?', depth, children: [],
    };

    if (depth >= maxDepth) return node;

    const relationTypes = s?.kind === 'class' || s?.kind === 'interface'
      ? ['has_method', 'calls']
      : ['calls'];
    const relationPlaceholders = relationTypes.map(() => '?').join(',');
    const callees = db.prepare(`
      SELECT DISTINCT r.target_id as id
      FROM symbol_refs r
      JOIN symbols target ON target.id = r.target_id
      WHERE r.source_id = ?
        AND r.type IN (${relationPlaceholders})
        AND r.repo = ?
        AND r.confidence >= 0.5
      ORDER BY target.start_line, target.name
    `).all(id, ...relationTypes, repo) as Array<{ id: string }>;

    for (const c of callees) {
      if (!visited.has(c.id)) {
        visited.add(c.id);
        node.children.push(buildTree(c.id, depth + 1));
      }
    }
    return node;
  }

  return buildTree(symbolId, 0);
}

// ── Hotspots (most connected symbols) ────────────────────────────────────────

export interface Hotspot {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  lines: number;
  caller_count: number;
  callee_count: number;
  total_connections: number;
  is_exported: number;
}

export function getHotspots(db: Database.Database, repo: string, limit = 20): Hotspot[] {
  return db.prepare(`
    WITH connection_counts AS (
      SELECT
        target_id AS symbol_id,
        COUNT(*) AS caller_count,
        0 AS callee_count
      FROM symbol_refs
      WHERE repo = ? AND type = 'calls'
      GROUP BY target_id

      UNION ALL

      SELECT
        source_id AS symbol_id,
        0 AS caller_count,
        COUNT(*) AS callee_count
      FROM symbol_refs
      WHERE repo = ? AND type = 'calls'
      GROUP BY source_id
    ),
    totals AS (
      SELECT
        symbol_id,
        SUM(caller_count) AS caller_count,
        SUM(callee_count) AS callee_count
      FROM connection_counts
      GROUP BY symbol_id
    )
    SELECT
      s.id, s.name, s.kind, s.file_path, s.start_line, s.end_line,
      (s.end_line - s.start_line + 1) as lines,
      s.is_exported,
      COALESCE(t.caller_count, 0) AS caller_count,
      COALESCE(t.callee_count, 0) AS callee_count,
      COALESCE(t.caller_count, 0) + COALESCE(t.callee_count, 0) AS total_connections
    FROM symbols s
    LEFT JOIN totals t ON t.symbol_id = s.id
    WHERE s.repo = ? AND s.kind IN ('function', 'method', 'class')
    ORDER BY total_connections DESC
    LIMIT ?
  `).all(repo, repo, repo, limit) as Hotspot[];
}

// ── Unused Exports (dead code) ───────────────────────────────────────────────

export interface UnusedExport {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
}

export function getUnusedExports(db: Database.Database, repo: string): UnusedExport[] {
  return db.prepare(`
    SELECT s.id, s.name, s.kind, s.file_path, s.start_line, s.end_line
    FROM symbols s
    WHERE s.repo = ? AND s.is_exported = 1 AND s.kind NOT IN ('file', 'folder', 'variable')
      AND NOT EXISTS (
        SELECT 1 FROM symbol_refs r WHERE r.target_id = s.id AND r.type = 'calls' AND r.repo = ?
      )
    ORDER BY s.file_path, s.start_line
  `).all(repo, repo) as UnusedExport[];
}

// ── File Dependencies ────────────────────────────────────────────────────────

export interface FileDep {
  path: string;
  direction: 'imports' | 'imported_by';
  symbol_count: number;
}

export function getFileDependencies(db: Database.Database, repo: string, filePath: string): {
  imports: FileDep[];
  imported_by: FileDep[];
} {
  const imports = db.prepare(`
    SELECT imported_path as path, COUNT(*) as symbol_count
    FROM import_map WHERE repo = ? AND importer_path = ?
    GROUP BY imported_path ORDER BY symbol_count DESC
  `).all(repo, filePath).map((r: any) => ({ path: r.path, direction: 'imports' as const, symbol_count: r.symbol_count }));

  const imported_by = db.prepare(`
    SELECT importer_path as path, COUNT(*) as symbol_count
    FROM import_map WHERE repo = ? AND imported_path = ?
    GROUP BY importer_path ORDER BY symbol_count DESC
  `).all(repo, filePath).map((r: any) => ({ path: r.path, direction: 'imported_by' as const, symbol_count: r.symbol_count }));

  return { imports, imported_by };
}

// ── Repo Stats ───────────────────────────────────────────────────────────────

export interface CodeIntelStats {
  total_symbols: number;
  total_refs: number;
  total_files: number;
  symbols_by_kind: Record<string, number>;
  refs_by_type: Record<string, number>;
  top_callers: Array<{ name: string; file_path: string; count: number }>;
  exported_count: number;
  unused_export_count: number;
  avg_confidence: number;
}

export function getCodeIntelStats(db: Database.Database, repo: string): CodeIntelStats {
  const total_symbols = (db.prepare('SELECT COUNT(*) as c FROM symbols WHERE repo = ? AND kind NOT IN (\'file\',\'folder\')').get(repo) as any).c;
  const total_refs = (db.prepare('SELECT COUNT(*) as c FROM symbol_refs WHERE repo = ?').get(repo) as any).c;
  const total_files = (db.prepare('SELECT COUNT(DISTINCT file_path) as c FROM symbols WHERE repo = ?').get(repo) as any).c;

  const kindRows = db.prepare('SELECT kind, COUNT(*) as c FROM symbols WHERE repo = ? AND kind NOT IN (\'file\',\'folder\') GROUP BY kind ORDER BY c DESC').all(repo) as Array<{ kind: string; c: number }>;
  const symbols_by_kind: Record<string, number> = {};
  for (const r of kindRows) symbols_by_kind[r.kind] = r.c;

  const typeRows = db.prepare('SELECT type, COUNT(*) as c FROM symbol_refs WHERE repo = ? GROUP BY type ORDER BY c DESC').all(repo) as Array<{ type: string; c: number }>;
  const refs_by_type: Record<string, number> = {};
  for (const r of typeRows) refs_by_type[r.type] = r.c;

  const top_callers = db.prepare(`
    SELECT s.name, s.file_path, COUNT(*) as count
    FROM symbol_refs r JOIN symbols s ON s.id = r.target_id
    WHERE r.repo = ? AND r.type = 'calls'
    GROUP BY r.target_id ORDER BY count DESC LIMIT 10
  `).all(repo) as Array<{ name: string; file_path: string; count: number }>;

  const exported_count = (db.prepare('SELECT COUNT(*) as c FROM symbols WHERE repo = ? AND is_exported = 1 AND kind NOT IN (\'file\',\'folder\')').get(repo) as any).c;

  const unused = getUnusedExports(db, repo);

  const avgConf = db.prepare('SELECT AVG(confidence) as a FROM symbol_refs WHERE repo = ?').get(repo) as any;

  return {
    total_symbols,
    total_refs,
    total_files,
    symbols_by_kind,
    refs_by_type,
    top_callers,
    exported_count,
    unused_export_count: unused.length,
    avg_confidence: avgConf?.a ?? 0,
  };
}

// ── Re-exports for convenience ───────────────────────────────────────────────
export { getImpact, findSymbolByName } from './impact.js';
export { getCallersOf, getFileSymbols, getCallerCount } from './storage.js';
