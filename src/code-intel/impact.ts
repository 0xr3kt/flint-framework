import type Database from 'better-sqlite3';
import type { ImpactResult, SymbolInfo, RiskLevel } from './types.js';

/**
 * BFS impact analysis on SQLite. O(maxDepth) SQL queries regardless of graph size.
 */
export function getImpact(
  db: Database.Database,
  repo: string,
  symbolId: string,
  direction: 'upstream' | 'downstream' = 'upstream',
  maxDepth = 3,
  minConfidence = 0.5,
): ImpactResult {
  const symbolRow = db.prepare('SELECT * FROM symbols WHERE id = ?').get(symbolId) as any;
  if (!symbolRow) {
    return { symbolId, symbolName: '?', direction, risk: 'LOW', totalCount: 0, directCount: 0, byDepth: {} };
  }

  const visited = new Set<string>([symbolId]);
  let frontier = [symbolId];
  const byDepth: Record<number, SymbolInfo[]> = {};

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const placeholders = frontier.map(() => '?').join(',');
    const query = direction === 'upstream'
      ? `SELECT DISTINCT r.source_id as id, r.confidence FROM symbol_refs r
         WHERE r.target_id IN (${placeholders}) AND r.type = 'calls' AND r.confidence >= ? AND r.repo = ?`
      : `SELECT DISTINCT r.target_id as id, r.confidence FROM symbol_refs r
         WHERE r.source_id IN (${placeholders}) AND r.type = 'calls' AND r.confidence >= ? AND r.repo = ?`;

    const rows = db.prepare(query).all(...frontier, minConfidence, repo) as Array<{ id: string }>;

    const nextFrontier: string[] = [];
    for (const row of rows) {
      if (!visited.has(row.id)) {
        visited.add(row.id);
        nextFrontier.push(row.id);
      }
    }

    if (nextFrontier.length > 0) {
      // Fetch symbol details for this depth
      const detailPlaceholders = nextFrontier.map(() => '?').join(',');
      const details = db.prepare(
        `SELECT id, repo, file_path AS filePath, name, kind,
                start_line AS startLine, end_line AS endLine,
                is_exported AS isExported, parent_id AS parentId,
                parameter_count AS parameterCount, return_type AS returnType,
                is_async AS isAsync, content, indexed_at AS indexedAt
         FROM symbols WHERE id IN (${detailPlaceholders})`
      ).all(...nextFrontier) as SymbolInfo[];
      byDepth[depth] = details;
    }

    frontier = nextFrontier;
  }

  const directCount = byDepth[1]?.length ?? 0;
  const totalCount = Object.values(byDepth).reduce((s, arr) => s + arr.length, 0);

  let risk: RiskLevel = 'LOW';
  if (directCount >= 30 || totalCount >= 200) risk = 'CRITICAL';
  else if (directCount >= 15 || totalCount >= 100) risk = 'HIGH';
  else if (directCount >= 5 || totalCount >= 30) risk = 'MEDIUM';

  return {
    symbolId,
    symbolName: symbolRow.name,
    direction,
    risk,
    totalCount,
    directCount,
    byDepth,
  };
}

/**
 * Find a symbol by name (with disambiguation: prefer class > function > method).
 */
export function findSymbolByName(
  db: Database.Database, repo: string, name: string, filePath?: string,
): string | null {
  const filters = filePath
    ? 'repo = ? AND name = ? AND file_path = ?'
    : 'repo = ? AND name = ?';
  const params = filePath ? [repo, name, filePath] : [repo, name];

  // Prefer class/interface > function > method
  for (const kind of ['class', 'interface', 'function', 'method']) {
    const row = db.prepare(
      `SELECT id FROM symbols WHERE ${filters} AND kind = ? LIMIT 1`
    ).get(...params, kind) as { id: string } | undefined;
    if (row) return row.id;
  }

  // Any kind
  const row = db.prepare(
    `SELECT id FROM symbols WHERE ${filters} LIMIT 1`
  ).get(...params) as { id: string } | undefined;
  return row?.id ?? null;
}
