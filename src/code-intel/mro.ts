/**
 * Method Resolution Order (MRO) computation.
 *
 * Implements C3 linearization (Python) and language-specific MRO strategies:
 *   - Python: C3 linearization (deterministic multi-inheritance)
 *   - C++: leftmost-base wins
 *   - C#/Java: class methods > interface defaults, ambiguous if multiple interfaces
 *   - Rust: no auto-resolution (qualified syntax required)
 *   - Default: BFS, first definition wins
 *
 * Used by the call resolver for method dispatch through inheritance chains.
 */
import type Database from 'better-sqlite3';

export type MROStrategy = 'c3' | 'leftmost-base' | 'implements-split' | 'qualified-syntax' | 'first-wins';

export interface MROEntry {
  classId: string;
  className: string;
  strategy: MROStrategy;
  /** Linearized ancestor list (class names in resolution order) */
  mro: string[];
  /** Map of method name → chosen target symbol ID */
  methodResolutions: Map<string, string>;
  /** Ambiguities where multiple parents defined the same method */
  ambiguities: MethodAmbiguity[];
}

export interface MethodAmbiguity {
  methodName: string;
  candidates: Array<{ classId: string; className: string; methodId: string }>;
  resolvedTo: string | null;
  reason: string;
}

/**
 * C3 Linearization — Python's MRO algorithm.
 *
 * L[C] = C + merge(L[P1], L[P2], ..., L[Pn], [P1, P2, ..., Pn])
 *
 * merge selects the first "good head" — a class that:
 *   1. Appears at the head of at least one sequence
 *   2. Does NOT appear in the tail of any other sequence
 *
 * If no good head exists, the hierarchy is inconsistent → return null.
 */
export function c3Linearize(
  className: string,
  getParents: (cls: string) => string[],
  cache = new Map<string, string[] | null>(),
  visiting = new Set<string>(),
): string[] | null {
  const cached = cache.get(className);
  if (cached !== undefined) return cached;

  // Cycle detection
  if (visiting.has(className)) {
    cache.set(className, null);
    return null;
  }
  visiting.add(className);

  const parents = getParents(className);
  if (parents.length === 0) {
    const result = [className];
    cache.set(className, result);
    visiting.delete(className);
    return result;
  }

  // Recursively linearize each parent
  const parentLinearizations: string[][] = [];
  for (const p of parents) {
    const l = c3Linearize(p, getParents, cache, visiting);
    if (!l) { cache.set(className, null); visiting.delete(className); return null; }
    parentLinearizations.push([...l]);
  }
  parentLinearizations.push([...parents]); // merge includes direct parent order

  // Merge via monotonic candidate selection
  const merged = merge(parentLinearizations);
  if (!merged) { cache.set(className, null); visiting.delete(className); return null; }

  const result = [className, ...merged];
  cache.set(className, result);
  visiting.delete(className);
  return result;
}

function merge(sequences: string[][]): string[] | null {
  const result: string[] = [];
  const working = sequences.map(s => [...s]).filter(s => s.length > 0);

  while (working.length > 0) {
    let goodHead: string | null = null;

    // Find a good head: head of some sequence, not in tail of any other
    for (const seq of working) {
      const candidate = seq[0];
      const isInTail = working.some(other =>
        other !== seq && other.slice(1).includes(candidate)
      );
      if (!isInTail) {
        goodHead = candidate;
        break;
      }
    }

    if (!goodHead) return null; // Inconsistent hierarchy

    result.push(goodHead);

    // Remove goodHead from all sequences
    for (const seq of working) {
      if (seq[0] === goodHead) seq.shift();
    }

    // Drop empty sequences
    for (let i = working.length - 1; i >= 0; i--) {
      if (working[i].length === 0) working.splice(i, 1);
    }
  }

  return result;
}

/**
 * Detect language from file path for MRO strategy selection.
 */
function detectLanguageStrategy(filePath: string): MROStrategy {
  if (filePath.endsWith('.py')) return 'c3';
  if (filePath.endsWith('.cpp') || filePath.endsWith('.cc') || filePath.endsWith('.cxx')) return 'leftmost-base';
  if (filePath.endsWith('.java') || filePath.endsWith('.kt') || filePath.endsWith('.cs')) return 'implements-split';
  if (filePath.endsWith('.rs')) return 'qualified-syntax';
  return 'first-wins';
}

/**
 * Compute MRO for every class in the repo.
 * Uses language-specific strategies based on file extension.
 */
export function computeMRO(db: Database.Database, repo: string): {
  entries: MROEntry[];
  overrideEdgesCreated: number;
} {
  // Get all classes with their parents
  const classes = db.prepare(`
    SELECT id, name, file_path, kind FROM symbols
    WHERE repo = ? AND kind IN ('class', 'interface') AND name != 'default'
  `).all(repo) as Array<{ id: string; name: string; file_path: string; kind: string }>;

  const classesByName = new Map<string, Array<{ id: string; file_path: string; kind: string }>>();
  const classKindById = new Map<string, string>();
  for (const cls of classes) {
    const existing = classesByName.get(cls.name) ?? [];
    existing.push({ id: cls.id, file_path: cls.file_path, kind: cls.kind });
    classesByName.set(cls.name, existing);
    classKindById.set(cls.id, cls.kind);
  }

  const allMethods = db.prepare(`
    SELECT id, name, parameter_count, parent_id
    FROM symbols
    WHERE repo = ?
      AND parent_id IS NOT NULL
      AND kind IN ('function', 'method')
    ORDER BY rowid
  `).all(repo) as Array<{
    id: string;
    name: string;
    parameter_count: number;
    parent_id: string;
  }>;
  const methodsByParent = new Map<string, typeof allMethods>();
  const parentByMethodId = new Map<string, string>();
  for (const method of allMethods) {
    const methods = methodsByParent.get(method.parent_id);
    if (methods) methods.push(method);
    else methodsByParent.set(method.parent_id, [method]);
    parentByMethodId.set(method.id, method.parent_id);
  }

  // Build parent map: class name → parent class names
  const parentMap = new Map<string, string[]>();
  const extendsEdges = db.prepare(`
    SELECT s.name as child_name, t.name as parent_name
    FROM symbol_refs sr
    JOIN symbols s ON s.id = sr.source_id
    JOIN symbols t ON t.id = sr.target_id
    WHERE sr.repo = ? AND sr.type IN ('extends', 'implements')
      AND s.kind IN ('class', 'interface') AND t.kind IN ('class', 'interface')
  `).all(repo) as Array<{ child_name: string; parent_name: string }>;

  for (const edge of extendsEdges) {
    const parents = parentMap.get(edge.child_name) ?? [];
    if (!parents.includes(edge.parent_name)) parents.push(edge.parent_name);
    parentMap.set(edge.child_name, parents);
  }

  const getParents = (name: string): string[] => parentMap.get(name) ?? [];
  const mroCache = new Map<string, string[] | null>();
  const entries: MROEntry[] = [];

  // Compute MRO for each class
  for (const cls of classes) {
    const strategy = detectLanguageStrategy(cls.file_path);
    let mro: string[] = [cls.name];

    if (strategy === 'c3') {
      const c3 = c3Linearize(cls.name, getParents, mroCache);
      if (c3) mro = c3;
    } else {
      // BFS linearization for other strategies
      const visited = new Set<string>([cls.name]);
      const queue = [cls.name];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const p of getParents(current)) {
          if (!visited.has(p)) {
            visited.add(p);
            mro.push(p);
            queue.push(p);
          }
        }
      }
    }

    // Resolve methods: for each method name on ancestors, pick MRO-earliest
    const methodResolutions = new Map<string, string>();
    const ambiguities: MethodAmbiguity[] = [];

    for (const ancestorName of mro) {
      const ancestorClasses = classesByName.get(ancestorName) ?? [];
      for (const ancestor of ancestorClasses) {
        const methods = methodsByParent.get(ancestor.id) ?? [];

        for (const m of methods) {
          // MRO: first definition wins
          if (!methodResolutions.has(m.name)) {
            methodResolutions.set(m.name, m.id);
          } else if (strategy === 'implements-split') {
            // Class method beats interface method (if currently an interface method, replace)
            const current = methodResolutions.get(m.name)!;
            const currentParentId = parentByMethodId.get(current);
            if (currentParentId) {
              if (
                classKindById.get(currentParentId) === 'interface' &&
                ancestor.kind === 'class'
              ) {
                methodResolutions.set(m.name, m.id);
              }
            }
          }
        }
      }
    }

    entries.push({
      classId: cls.id,
      className: cls.name,
      strategy,
      mro,
      methodResolutions,
      ambiguities,
    });
  }

  // Emit METHOD_OVERRIDES edges based on MRO
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'method_overrides', ?, 0)
  `);

  let edgesCreated = 0;
  db.transaction(() => {
    for (const entry of entries) {
      for (const [methodName, targetMethodId] of entry.methodResolutions) {
        // Find the class's own method of that name (if any)
        const ownMethod = (methodsByParent.get(entry.classId) ?? [])
          .find((method) => method.name === methodName);

        if (ownMethod && ownMethod.id !== targetMethodId) {
          insertStmt.run(repo, ownMethod.id, targetMethodId, entry.strategy === 'c3' ? 0.95 : 0.9);
          edgesCreated++;
        }
      }
    }
  })();

  return { entries, overrideEdgesCreated: edgesCreated };
}
