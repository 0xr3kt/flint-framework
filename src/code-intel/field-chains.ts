/**
 * Field access chain resolution.
 *
 * Resolves expressions like `user.profile.address.getCity()` by walking the
 * property chain and looking up each step's return type.
 *
 * Process:
 *   1. Parse the chain into segments: `user` → `profile` → `address` → `getCity`
 *   2. Look up `user`'s type from type env (say, `User`)
 *   3. Look up `User.profile`'s type (field on User class, say `Profile`)
 *   4. Look up `Profile.address`'s type (field on Profile, say `Address`)
 *   5. Look up `Address.getCity` (method) — resolve the call
 *
 * Each step emits an 'accesses' edge. The final step resolves to a 'calls' edge.
 */
import type Database from 'better-sqlite3';

export interface FieldChainStep {
  segment: string;     // the property/method name
  resolvedType: string | null;
  resolvedSymbolId: string | null;
  confidence: number;
}

export interface FieldChainResolution {
  chain: string[];
  steps: FieldChainStep[];
  finalSymbolId: string | null;
  finalConfidence: number;
}

/**
 * Resolve a field access chain through the code graph.
 *
 * @param receiverType The type of the first segment (from type env)
 * @param chain The property chain: ['profile', 'address', 'getCity']
 */
export function resolveFieldChain(
  db: Database.Database,
  repo: string,
  receiverType: string,
  chain: string[],
): FieldChainResolution {
  const steps: FieldChainStep[] = [];
  let currentType: string | null = receiverType;
  let currentSymbolId: string | null = null;
  let confidence = 0.95;

  for (let i = 0; i < chain.length; i++) {
    const segment = chain[i];
    const isLast = i === chain.length - 1;

    if (!currentType) {
      steps.push({ segment, resolvedType: null, resolvedSymbolId: null, confidence: 0 });
      break;
    }

    // Find the class for currentType
    const classRow = db.prepare(`
      SELECT id FROM symbols
      WHERE repo = ? AND name = ? AND kind IN ('class', 'interface') LIMIT 1
    `).get(repo, currentType) as { id: string } | undefined;

    if (!classRow) {
      steps.push({ segment, resolvedType: null, resolvedSymbolId: null, confidence: 0 });
      break;
    }

    // Find the property/method on that class
    // First try direct member, then walk EXTENDS chain
    const directMember = db.prepare(`
      SELECT id, kind, return_type FROM symbols
      WHERE repo = ? AND parent_id = ? AND name = ?
      LIMIT 1
    `).get(repo, classRow.id, segment) as { id: string; kind: string; return_type: string | null } | undefined;

    let member = directMember;

    // If not found directly, walk EXTENDS chain (inherited members)
    if (!member) {
      const ancestors = db.prepare(`
        SELECT sr.target_id FROM symbol_refs sr
        WHERE sr.repo = ? AND sr.source_id = ? AND sr.type IN ('extends', 'implements')
      `).all(repo, classRow.id) as Array<{ target_id: string }>;

      for (const a of ancestors) {
        const inherited = db.prepare(`
          SELECT id, kind, return_type FROM symbols
          WHERE repo = ? AND parent_id = ? AND name = ? LIMIT 1
        `).get(repo, a.target_id, segment) as { id: string; kind: string; return_type: string | null } | undefined;
        if (inherited) {
          member = inherited;
          confidence *= 0.90;
          break;
        }
      }
    }

    if (!member) {
      steps.push({ segment, resolvedType: null, resolvedSymbolId: null, confidence: 0 });
      break;
    }

    currentSymbolId = member.id;
    currentType = member.return_type ?? null;

    // If it's a method call at the end, return type is what matters
    steps.push({
      segment,
      resolvedType: currentType,
      resolvedSymbolId: member.id,
      confidence,
    });

    // Decay confidence slightly per hop
    confidence *= 0.95;

    if (isLast) break;
  }

  return {
    chain,
    steps,
    finalSymbolId: currentSymbolId,
    finalConfidence: steps.length > 0 ? steps[steps.length - 1].confidence : 0,
  };
}

/**
 * Emit ACCESSES edges for a field chain into the database.
 * Used during the indexing pass for receiver chains.
 */
export function emitFieldChainEdges(
  db: Database.Database,
  repo: string,
  sourceSymbolId: string,
  resolution: FieldChainResolution,
): number {
  if (!resolution.finalSymbolId) return 0;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'accesses', ?, 0)
  `);

  let edges = 0;
  let prevId: string | null = sourceSymbolId;
  for (const step of resolution.steps) {
    if (!step.resolvedSymbolId) break;
    if (prevId && step.resolvedSymbolId !== prevId) {
      insertStmt.run(repo, prevId, step.resolvedSymbolId, step.confidence);
      edges++;
    }
    prevId = step.resolvedSymbolId;
  }

  return edges;
}
