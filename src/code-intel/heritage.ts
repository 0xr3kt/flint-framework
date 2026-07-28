/**
 * Heritage processor — builds class hierarchy edges (extends, implements).
 * Runs as a post-processing pass after all symbols are indexed.
 *
 * Creates:
 *   - EXTENDS edges: class A extends B
 *   - IMPLEMENTS edges: class A implements I
 *   - method_overrides: concrete method overrides inherited method
 *   - method_implements: concrete method implements interface method
 */
import type Database from 'better-sqlite3';

interface HeritageEdge {
  sourceId: string;
  targetId: string;
  type: 'extends' | 'implements';
  confidence: number;
}

interface MethodEdge {
  sourceId: string;
  targetId: string;
  type: 'method_overrides' | 'method_implements';
  confidence: number;
}

/**
 * Build heritage edges from constructor-form calls that actually represent
 * class inheritance (extends/implements).
 *
 * Our extractors emit heritage as `callForm: 'constructor'` calls from the
 * class declaration. This function converts those into proper EXTENDS/IMPLEMENTS
 * edges based on whether the target is a class or interface.
 */
export function processHeritage(db: Database.Database, repo: string): {
  heritageEdges: number;
  methodEdges: number;
} {
  // Find all classes/interfaces with their IDs
  const allClasses = db.prepare(`
    SELECT id, name, kind, file_path FROM symbols
    WHERE repo = ? AND kind IN ('class', 'interface') AND name != 'default'
  `).all(repo) as Array<{ id: string; name: string; kind: string; file_path: string }>;

  const classByName = new Map<string, Array<{ id: string; kind: string; file_path: string }>>();
  for (const cls of allClasses) {
    const existing = classByName.get(cls.name) ?? [];
    existing.push({ id: cls.id, kind: cls.kind, file_path: cls.file_path });
    classByName.set(cls.name, existing);
  }

  // Find all "constructor" call refs that originate from classes (these are heritage)
  // A class node emitting a constructor call to another class name = extends/implements
  const heritageCallRows = db.prepare(`
    SELECT sr.source_id, sr.target_id, t.kind as target_kind, t.name as target_name,
           s.name as source_name, s.kind as source_kind
    FROM symbol_refs sr
    JOIN symbols s ON s.id = sr.source_id
    JOIN symbols t ON t.id = sr.target_id
    WHERE sr.repo = ? AND sr.type = 'calls'
      AND s.kind IN ('class', 'interface')
      AND t.kind IN ('class', 'interface')
  `).all(repo) as Array<{
    source_id: string; target_id: string;
    target_kind: string; target_name: string;
    source_name: string; source_kind: string;
  }>;

  const heritageEdges: HeritageEdge[] = [];
  const seenEdges = new Set<string>();

  for (const row of heritageCallRows) {
    const key = `${row.source_id}→${row.target_id}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);

    // Determine edge type based on target kind
    const edgeType: 'extends' | 'implements' =
      row.target_kind === 'interface' ? 'implements' : 'extends';

    // Heuristic: C#/Java interface naming (IFoo)
    if (row.target_name.match(/^I[A-Z]/) && row.target_kind === 'class') {
      // Likely an interface despite being stored as class
    }

    heritageEdges.push({
      sourceId: row.source_id,
      targetId: row.target_id,
      type: edgeType,
      confidence: 0.90,
    });
  }

  // Also scan for heritage from import-based resolution
  // Classes that extend other classes referenced by name
  const classesWithParents = db.prepare(`
    SELECT s.id, s.name, s.file_path, s.kind FROM symbols s
    WHERE s.repo = ? AND s.kind IN ('class', 'interface')
  `).all(repo) as Array<{ id: string; name: string; file_path: string; kind: string }>;

  // Insert heritage edges
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, ?, ?, 0)
  `);

  let heritageCount = 0;
  db.transaction(() => {
    for (const edge of heritageEdges) {
      insertStmt.run(repo, edge.sourceId, edge.targetId, edge.type, edge.confidence);
      heritageCount++;
    }
  })();

  // ── Method override/implement detection ───────────────────────────────
  const methodEdges: MethodEdge[] = [];

  // For each extends edge: find matching method names between parent and child
  for (const edge of heritageEdges) {
    const childMethods = db.prepare(`
      SELECT id, name, parameter_count FROM symbols
      WHERE repo = ? AND parent_id = ? AND kind IN ('function', 'method')
    `).all(repo, edge.sourceId) as Array<{ id: string; name: string; parameter_count: number }>;

    const parentMethods = db.prepare(`
      SELECT id, name, parameter_count FROM symbols
      WHERE repo = ? AND parent_id = ? AND kind IN ('function', 'method')
    `).all(repo, edge.targetId) as Array<{ id: string; name: string; parameter_count: number }>;

    const parentByName = new Map<string, Array<{ id: string; parameter_count: number }>>();
    for (const m of parentMethods) {
      const existing = parentByName.get(m.name) ?? [];
      existing.push({ id: m.id, parameter_count: m.parameter_count });
      parentByName.set(m.name, existing);
    }

    for (const childMethod of childMethods) {
      const parentMatches = parentByName.get(childMethod.name);
      if (!parentMatches) continue;

      // Find best match by arity
      let bestMatch = parentMatches[0];
      let bestConfidence = 0.75;
      for (const pm of parentMatches) {
        if (pm.parameter_count === childMethod.parameter_count) {
          bestMatch = pm;
          bestConfidence = 0.95;
          break;
        }
      }

      if (bestMatch) {
        methodEdges.push({
          sourceId: childMethod.id,
          targetId: bestMatch.id,
          type: edge.type === 'implements' ? 'method_implements' : 'method_overrides',
          confidence: bestConfidence,
        });
      }
    }
  }

  // Insert method edges
  let methodCount = 0;
  db.transaction(() => {
    for (const edge of methodEdges) {
      insertStmt.run(repo, edge.sourceId, edge.targetId, edge.type, edge.confidence);
      methodCount++;
    }
  })();

  return { heritageEdges: heritageCount, methodEdges: methodCount };
}

/**
 * Get the full inheritance chain for a class (BFS walk up extends edges).
 */
export function getInheritanceChain(db: Database.Database, repo: string, classId: string): string[] {
  const chain: string[] = [];
  const visited = new Set<string>([classId]);
  const queue = [classId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const parents = db.prepare(`
      SELECT target_id FROM symbol_refs
      WHERE repo = ? AND source_id = ? AND type IN ('extends', 'implements')
    `).all(repo, current) as Array<{ target_id: string }>;

    for (const p of parents) {
      if (!visited.has(p.target_id)) {
        visited.add(p.target_id);
        chain.push(p.target_id);
        queue.push(p.target_id);
      }
    }
  }

  return chain;
}

/**
 * Get all classes that implement a given interface.
 */
export function getImplementors(db: Database.Database, repo: string, interfaceId: string): Array<{ id: string; name: string }> {
  return db.prepare(`
    SELECT s.id, s.name FROM symbol_refs sr
    JOIN symbols s ON s.id = sr.source_id
    WHERE sr.repo = ? AND sr.target_id = ? AND sr.type = 'implements'
  `).all(repo, interfaceId) as Array<{ id: string; name: string }>;
}
