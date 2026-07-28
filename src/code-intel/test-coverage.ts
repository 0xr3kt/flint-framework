/**
 * Test coverage mapping.
 *
 * Maps test symbols → source symbols they exercise. Used for:
 *   - Test impact analysis (which tests need to run when X changes?)
 *   - Gap detection (which symbols have no test coverage?)
 *   - Prioritization (which tests are most critical based on caller count?)
 *
 * Approach:
 *   1. Identify test symbols by file path patterns (.test.ts, .spec.ts, _test.py, etc.)
 *   2. For each test, walk its call edges → those target symbols are "exercised"
 *   3. Store as a lightweight coverage table
 */
import type Database from 'better-sqlite3';

export interface TestCoverageEntry {
  testSymbolId: string;
  testName: string;
  testFile: string;
  sourceSymbolId: string;
  sourceName: string;
  sourceFile: string;
  confidence: number;
}

export interface CoverageStats {
  totalTests: number;
  totalCoveredSymbols: number;
  avgSymbolsPerTest: number;
  uncoveredSymbols: number;
  uncoveredExportedSymbols: Array<{ id: string; name: string; file_path: string }>;
}

const TEST_FILE_PATTERNS = [
  /\.test\.[tj]sx?$/,
  /\.spec\.[tj]sx?$/,
  /__tests__\//,
  /\/tests?\//,
  /_test\.py$/,
  /test_[\w]+\.py$/,
  /_test\.go$/,
  /Test\.java$/,
  /Spec\.java$/,
  /_spec\.rb$/,
  /Test\.php$/,
  /Tests\.cs$/,
];

function isTestFile(filePath: string): boolean {
  return TEST_FILE_PATTERNS.some(p => p.test(filePath));
}

function getTestSymbols(
  db: Database.Database,
  repo: string,
): Array<{ id: string; name: string; file_path: string }> {
  const candidates = db.prepare(`
    SELECT id, name, kind, file_path, content FROM symbols
    WHERE repo = ? AND (
      kind = 'test'
      OR (
        kind IN ('function', 'method')
        AND (
          name LIKE 'test[_:]%'
          OR name GLOB 'Test[A-Z]*'
          OR content LIKE '@Test%'
        )
      )
    )
  `).all(repo) as Array<{
    id: string;
    name: string;
    kind: string;
    file_path: string;
    content: string | null;
  }>;
  return candidates.filter((symbol) => isTestFile(symbol.file_path));
}

/**
 * Build the test coverage map for a repo.
 * Creates a `test_coverage_map` table storing (test → source) edges.
 */
export function buildTestCoverage(db: Database.Database, repo: string): {
  entries: number;
  tests: number;
  sources_covered: number;
} {
  // Ensure table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_coverage_map (
      repo TEXT NOT NULL,
      test_symbol_id TEXT NOT NULL,
      source_symbol_id TEXT NOT NULL,
      confidence REAL NOT NULL,
      PRIMARY KEY (repo, test_symbol_id, source_symbol_id)
    )
  `);

  db.prepare('DELETE FROM test_coverage_map WHERE repo = ?').run(repo);

  // Explicit test-case symbols are emitted for JS/TS test callbacks. The
  // naming fallbacks preserve support for conventional tests in other languages.
  const testSymbols = getTestSymbols(db, repo);

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO test_coverage_map (repo, test_symbol_id, source_symbol_id, confidence)
    VALUES (?, ?, ?, ?)
  `);
  const callRows = db.prepare(`
    SELECT sr.source_id, sr.target_id, sr.confidence, s.file_path, s.kind
    FROM symbol_refs sr
    JOIN symbols s ON s.id = sr.target_id
    WHERE sr.repo = ? AND sr.type = 'calls'
    ORDER BY sr.source_id, sr.target_id, sr.type
  `).all(repo) as Array<{
    source_id: string;
    target_id: string;
    confidence: number;
    file_path: string;
    kind: string;
  }>;
  const callsBySource = new Map<string, typeof callRows>();
  for (const row of callRows) {
    const calls = callsBySource.get(row.source_id);
    if (calls) calls.push(row);
    else callsBySource.set(row.source_id, [row]);
  }

  let entries = 0;
  const covered = new Set<string>();

  db.transaction(() => {
    for (const test of testSymbols) {
      // Find everything this test calls (direct + 1 hop)
      const directCalls = (callsBySource.get(test.id) ?? []).filter(
        (call) =>
          call.kind === 'function'
          || call.kind === 'method'
          || call.kind === 'class',
      );

      for (const call of directCalls) {
        if (isTestFile(call.file_path)) continue; // skip test-to-test
        insertStmt.run(repo, test.id, call.target_id, call.confidence);
        covered.add(call.target_id);
        entries++;

        // 1-hop walk — targets the direct callee calls (transitive coverage)
        const transitive = (callsBySource.get(call.target_id) ?? [])
          .filter(
            (target) =>
              target.confidence >= 0.7
              && (target.kind === 'function' || target.kind === 'method'),
          )
          .slice(0, 10);

        for (const t of transitive) {
          if (isTestFile(t.file_path)) continue;
          insertStmt.run(repo, test.id, t.target_id, 0.5); // lower confidence for transitive
          covered.add(t.target_id);
          entries++;
        }
      }
    }
  })();

  return {
    entries,
    tests: testSymbols.length,
    sources_covered: covered.size,
  };
}

/**
 * Get coverage statistics.
 */
export function getCoverageStats(db: Database.Database, repo: string): CoverageStats {
  try {
    const tests = getTestSymbols(db, repo).length;

    const covered = (db.prepare(
      'SELECT COUNT(DISTINCT source_symbol_id) as c FROM test_coverage_map WHERE repo = ?'
    ).get(repo) as { c: number }).c;

    const totalEntries = (db.prepare(
      'SELECT COUNT(*) as c FROM test_coverage_map WHERE repo = ?'
    ).get(repo) as { c: number }).c;

    // Find exported symbols that are NOT covered
    const uncovered = db.prepare(`
      SELECT s.id, s.name, s.file_path FROM symbols s
      WHERE s.repo = ? AND s.is_exported = 1 AND s.kind IN ('function', 'method', 'class')
        AND s.id NOT IN (SELECT source_symbol_id FROM test_coverage_map WHERE repo = ?)
      LIMIT 50
    `).all(repo, repo) as Array<{ id: string; name: string; file_path: string }>;

    return {
      totalTests: tests,
      totalCoveredSymbols: covered,
      avgSymbolsPerTest: tests > 0 ? Math.round((totalEntries / tests) * 10) / 10 : 0,
      uncoveredSymbols: uncovered.length,
      uncoveredExportedSymbols: uncovered,
    };
  } catch {
    return {
      totalTests: 0, totalCoveredSymbols: 0, avgSymbolsPerTest: 0,
      uncoveredSymbols: 0, uncoveredExportedSymbols: [],
    };
  }
}

/**
 * Given a set of changed symbols, return which tests need to run.
 */
export function getTestImpact(
  db: Database.Database,
  repo: string,
  changedSymbolIds: string[],
): Array<{ testId: string; testName: string; testFile: string; exercises: string[]; priority: number }> {
  if (changedSymbolIds.length === 0) return [];

  try {
    const placeholders = changedSymbolIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT tcm.test_symbol_id, t.name as test_name, t.file_path as test_file,
             tcm.source_symbol_id, s.name as source_name,
             tcm.confidence
      FROM test_coverage_map tcm
      JOIN symbols t ON t.id = tcm.test_symbol_id
      JOIN symbols s ON s.id = tcm.source_symbol_id
      WHERE tcm.repo = ? AND tcm.source_symbol_id IN (${placeholders})
    `).all(repo, ...changedSymbolIds) as Array<{
      test_symbol_id: string; test_name: string; test_file: string;
      source_symbol_id: string; source_name: string; confidence: number;
    }>;

    // Group by test
    const byTest = new Map<string, { testName: string; testFile: string; exercises: string[]; totalConfidence: number }>();
    for (const r of rows) {
      if (!byTest.has(r.test_symbol_id)) {
        byTest.set(r.test_symbol_id, { testName: r.test_name, testFile: r.test_file, exercises: [], totalConfidence: 0 });
      }
      const entry = byTest.get(r.test_symbol_id)!;
      entry.exercises.push(r.source_name);
      entry.totalConfidence += r.confidence;
    }

    return [...byTest.entries()]
      .map(([testId, data]) => ({
        testId,
        testName: data.testName,
        testFile: data.testFile,
        exercises: data.exercises,
        priority: Math.round(data.totalConfidence * 100) / 100,
      }))
      .sort((a, b) => b.priority - a.priority);
  } catch {
    return [];
  }
}
