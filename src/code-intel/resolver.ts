import type Database from 'better-sqlite3';
import type { ExtractedCall, SymbolRef } from './types.js';

interface ResolvedCall {
  sourceId: string;
  targetId: string;
  confidence: number;
  tier: number;
}

/**
 * Resolve extracted calls to symbol IDs using 4-tier resolution.
 * Returns refs ready for insertion into symbol_refs.
 */
export function resolveCalls(
  db: Database.Database,
  repo: string,
  filePath: string,
  callerSymbolIds: Map<number, string>, // line → symbol ID of the containing function
  calls: ExtractedCall[],
  typeEnv: Map<string, string>,
): ResolvedCall[] {
  const resolved: ResolvedCall[] = [];

  // Prepare statements once
  const stmtTier0 = db.prepare(`
    SELECT s.id FROM symbols s
    WHERE s.repo = ? AND s.name = ? AND s.parent_id IN (
      SELECT id FROM symbols WHERE repo = ? AND name = ? AND kind IN ('class', 'interface')
    ) LIMIT 1
  `);

  const stmtTier1 = db.prepare(`
    SELECT s.id FROM import_map im
    JOIN symbols s ON s.repo = im.repo AND s.file_path = im.imported_path
      AND s.name = COALESCE(NULLIF(im.exported_name, ''), im.local_name)
    WHERE im.repo = ? AND im.importer_path = ? AND im.local_name = ?
    LIMIT 1
  `);

  const stmtTier2 = db.prepare(`
    SELECT id FROM symbols
    WHERE repo = ? AND file_path = ? AND name = ? AND kind IN ('function', 'method')
    LIMIT 1
  `);

  const stmtTier3 = db.prepare(`
    SELECT id FROM symbols
    WHERE repo = ? AND name = ? AND is_exported = 1 AND kind IN ('function', 'method', 'class')
    LIMIT 1
  `);

  for (const call of calls) {
    // Find which function this call is inside
    const sourceId = findContainingSymbol(callerSymbolIds, call.line);
    if (!sourceId) continue;

    let targetId: string | null = null;
    let confidence = 0;
    let tier = -1;

    // Tier 0: Direct method call with typed receiver
    if (call.callForm === 'member' && call.receiverType) {
      const row = stmtTier0.get(repo, call.calledName, repo, call.receiverType) as { id: string } | undefined;
      if (row) { targetId = row.id; confidence = 0.95; tier = 0; }
    }

    // Tier 0 fallback: receiver in typeEnv
    if (!targetId && call.callForm === 'member' && call.receiverName) {
      const inferredType = typeEnv.get(call.receiverName);
      if (inferredType) {
        const row = stmtTier0.get(repo, call.calledName, repo, inferredType) as { id: string } | undefined;
        if (row) { targetId = row.id; confidence = 0.92; tier = 0; }
      }
    }

    // Tier 1: Imported symbol
    if (!targetId && call.callForm === 'free') {
      const row = stmtTier1.get(repo, filePath, call.calledName) as { id: string } | undefined;
      if (row) { targetId = row.id; confidence = 0.90; tier = 1; }
    }

    // Tier 2: Same-file function
    if (!targetId) {
      const row = stmtTier2.get(repo, filePath, call.calledName) as { id: string } | undefined;
      if (row) { targetId = row.id; confidence = 0.85; tier = 2; }
    }

    // Tier 3: Fuzzy global (exported only)
    if (!targetId && call.callForm === 'free') {
      const row = stmtTier3.get(repo, call.calledName) as { id: string } | undefined;
      if (row) { targetId = row.id; confidence = 0.50; tier = 3; }
    }

    // Constructor: resolve class name
    if (!targetId && call.callForm === 'constructor') {
      const row = stmtTier3.get(repo, call.calledName) as { id: string } | undefined;
      if (row) { targetId = row.id; confidence = 0.90; tier = 1; }
    }

    if (targetId && targetId !== sourceId) {
      resolved.push({ sourceId, targetId, confidence, tier });
    }
  }

  return resolved;
}

/**
 * Find the symbol ID that contains the given line number.
 * callerSymbolIds maps line ranges to symbol IDs.
 */
function findContainingSymbol(lineToSymbol: Map<number, string>, line: number): string | null {
  // lineToSymbol is a map of startLine → symbolId
  // Find the symbol whose range contains this line
  let bestId: string | null = null;
  let bestStart = -1;
  for (const [startLine, symId] of lineToSymbol) {
    if (startLine <= line && startLine > bestStart) {
      bestId = symId;
      bestStart = startLine;
    }
  }
  return bestId;
}
