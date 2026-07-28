import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectFramework } from '../framework.js';
import { getStoredCommunities, storeCommunities } from '../community.js';
import { fullIndex, incrementalIndex } from '../index.js';
import { getCallTree, getFileDependencies } from '../queries.js';
import { hybridSearch, initSearchIndex } from '../search.js';
import { getCoverageStats } from '../test-coverage.js';

const REPO = 'fixture/code-intel';
const tempDirs: string[] = [];

function createDatabase(): Database.Database {
  const db = new Database(':memory:');
  db.exec(readFileSync(join(process.cwd(), 'src/db/schema.sql'), 'utf-8'));
  return db;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('code intelligence integration', () => {
  it('assigns calls to the innermost enclosing function, not nearby variables', async () => {
    const repoPath = mkdtempSync(join(tmpdir(), 'devsync-call-owner-'));
    tempDirs.push(repoPath);

    writeFileSync(
      join(repoPath, 'owners.ts'),
      [
        `export function target() { return 'done'; }`,
        'export function outer() {',
        `  const misleadingOwner = 'value';`,
        '  function inner() {',
        `    const result = target();`,
        '    return result;',
        '  }',
        '  inner();',
        '  return target();',
        '}',
      ].join('\n'),
    );

    const db = createDatabase();
    try {
      await fullIndex(db, REPO, repoPath);

      const callers = db.prepare(`
        SELECT source.name, source.kind
        FROM symbol_refs refs
        JOIN symbols target ON target.id = refs.target_id
        JOIN symbols source ON source.id = refs.source_id
        WHERE refs.repo = ? AND refs.type = 'calls' AND target.name = 'target'
        ORDER BY source.name
      `).all(REPO) as Array<{ name: string; kind: string }>;

      expect(callers).toEqual([
        { name: 'inner', kind: 'function' },
        { name: 'outer', kind: 'function' },
      ]);
    } finally {
      db.close();
    }
  });

  it('does not guess unrelated cross-file targets for unresolved free calls', async () => {
    const repoPath = mkdtempSync(join(tmpdir(), 'devsync-ambiguous-call-'));
    tempDirs.push(repoPath);

    writeFileSync(
      join(repoPath, 'unrelated.ts'),
      `export function update() { return 'unrelated'; }\n`,
    );
    writeFileSync(
      join(repoPath, 'service.ts'),
      [
        'export function saveRecord() {',
        '  update();',
        '}',
      ].join('\n'),
    );

    const db = createDatabase();
    try {
      await fullIndex(db, REPO, repoPath);

      const falseEdge = db.prepare(`
        SELECT refs.id
        FROM symbol_refs refs
        JOIN symbols source ON source.id = refs.source_id
        JOIN symbols target ON target.id = refs.target_id
        WHERE refs.repo = ?
          AND refs.type = 'calls'
          AND source.name = 'saveRecord'
          AND target.name = 'update'
      `).get(REPO);

      expect(falseEdge).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('resolves Python package imports without repository-specific aliases', async () => {
    const repoPath = mkdtempSync(join(tmpdir(), 'devsync-python-import-'));
    tempDirs.push(repoPath);

    const appPath = join(repoPath, 'backend', 'app', 'services');
    mkdirSync(appPath, { recursive: true });
    writeFileSync(
      join(appPath, 'security.py'),
      [
        'def stable_hash(value):',
        '    return value',
      ].join('\n'),
    );
    writeFileSync(
      join(appPath, 'runner.py'),
      [
        'from app.services.security import stable_hash',
        '',
        'def execute(value):',
        '    return stable_hash(value)',
      ].join('\n'),
    );

    const db = createDatabase();
    try {
      await fullIndex(db, REPO, repoPath);

      const edge = db.prepare(`
        SELECT refs.resolution_tier, target.file_path
        FROM symbol_refs refs
        JOIN symbols source ON source.id = refs.source_id
        JOIN symbols target ON target.id = refs.target_id
        WHERE refs.repo = ?
          AND refs.type = 'calls'
          AND source.name = 'execute'
          AND target.name = 'stable_hash'
      `).get(REPO) as {
        resolution_tier: number;
        file_path: string;
      } | undefined;

      expect(edge).toEqual({
        resolution_tier: 1,
        file_path: 'backend/app/services/security.py',
      });
    } finally {
      db.close();
    }
  });

  it('expands class traces through methods and their calls', async () => {
    const repoPath = mkdtempSync(join(tmpdir(), 'devsync-class-trace-'));
    tempDirs.push(repoPath);

    writeFileSync(
      join(repoPath, 'pipeline.ts'),
      [
        'export class Pipeline {',
        '  run() {',
        '    return this.persist();',
        '  }',
        '  persist() {',
        `    return 'saved';`,
        '  }',
        '}',
      ].join('\n'),
    );

    const db = createDatabase();
    try {
      await fullIndex(db, REPO, repoPath);
      const pipeline = db.prepare(
        `SELECT id FROM symbols WHERE repo = ? AND name = 'Pipeline' AND kind = 'class'`,
      ).get(REPO) as { id: string };

      const tree = getCallTree(db, REPO, pipeline.id, 3);

      expect(tree?.children.map((child) => child.name)).toContain('run');
      expect(tree?.children.find((child) => child.name === 'run')?.children)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'persist' }),
        ]));
    } finally {
      db.close();
    }
  });

  it('keeps hybrid search results isolated to the requested repository', async () => {
    const db = createDatabase();
    const insert = db.prepare(`
      INSERT INTO symbols
        (id, repo, file_path, name, kind, start_line, end_line, is_exported,
         parent_id, parameter_count, return_type, is_async, content, indexed_at)
      VALUES (?, ?, ?, ?, 'function', 1, 2, 1, NULL, 0, NULL, 0, ?, 1)
    `);

    try {
      insert.run('alpha.ts:1:alphaOnly', 'org/alpha', 'alpha.ts', 'alphaOnly', 'alpha repository');
      initSearchIndex(db, 'org/alpha');
      insert.run(
        'beta.ts:1:betaOnly',
        'org/beta',
        'beta.ts',
        'betaOnly',
        'betaExclusiveSentinel',
      );
      initSearchIndex(db, 'org/beta');

      const leaked = await hybridSearch(db, 'org/alpha', 'betaExclusiveSentinel', 10);
      expect(leaked).toEqual([]);

      const owned = await hybridSearch(db, 'org/alpha', 'alpha repository', 10);
      expect(owned.map((result) => result.name)).toContain('alphaOnly');
    } finally {
      db.close();
    }
  });

  it('stores and retrieves precomputed communities independently per repository', () => {
    const db = createDatabase();
    try {
      const fixture = {
        communities: [{
          id: 7,
          label: 'services',
          symbolCount: 2,
          cohesion: 0.9,
          members: ['a', 'b'],
        }],
        memberships: new Map([['a', 7], ['b', 7]]),
        modularity: 0.42,
      };
      const otherFixture = {
        communities: [{
          id: 7,
          label: 'frontend',
          symbolCount: 1,
          cohesion: 1,
          members: ['c'],
        }],
        memberships: new Map([['c', 7]]),
        modularity: 0.21,
      };

      storeCommunities(db, 'org/one', fixture);
      storeCommunities(db, 'org/two', otherFixture);

      expect(getStoredCommunities(db, 'org/one', 10)).toMatchObject({
        total: 1,
        modularity: 0.42,
        communities: [{
          id: 7,
          label: 'services',
          members: ['a', 'b'],
        }],
      });
      expect(getStoredCommunities(db, 'org/two', 10)).toMatchObject({
        total: 1,
        modularity: 0.21,
        communities: [{
          id: 7,
          label: 'frontend',
          members: ['c'],
        }],
      });
    } finally {
      db.close();
    }
  });

  it('keeps successful searches on the FTS path and batches caller counts', async () => {
    const db = createDatabase();
    const insertSymbol = db.prepare(`
      INSERT INTO symbols
        (id, repo, file_path, name, kind, start_line, end_line, is_exported,
         parent_id, parameter_count, return_type, is_async, content, indexed_at)
      VALUES (?, ?, ?, ?, 'function', 1, 2, 1, NULL, 0, NULL, 0, ?, 1)
    `);
    const insertRef = db.prepare(`
      INSERT INTO symbol_refs
        (repo, source_id, target_id, type, confidence, resolution_tier)
      VALUES (?, ?, ?, 'calls', 1, 0)
    `);

    try {
      const targetId = 'auth.ts:1:authenticateRequest';
      insertSymbol.run(
        targetId,
        REPO,
        'backend/security/auth.ts',
        'authenticateRequest',
        'authFlowSentinel',
      );
      insertSymbol.run('one.ts:1:firstCaller', REPO, 'one.ts', 'firstCaller', 'calls auth');
      insertSymbol.run('two.ts:1:secondCaller', REPO, 'two.ts', 'secondCaller', 'calls auth');
      insertRef.run(REPO, 'one.ts:1:firstCaller', targetId);
      insertRef.run(REPO, 'two.ts:1:secondCaller', targetId);
      initSearchIndex(db, REPO);

      const prepareSpy = vi.spyOn(db, 'prepare');
      const results = await hybridSearch(db, REPO, 'authFlowSentinel', 10);
      const preparedSql = prepareSpy.mock.calls.map(([sql]) => String(sql)).join('\n');

      expect(preparedSql).not.toContain('LOWER(s.name) LIKE');
      expect(results[0]).toMatchObject({
        id: targetId,
        caller_count: 2,
        source: 'bm25',
      });
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  });

  it('indexes file paths and retains LIKE as a zero-hit fallback', async () => {
    const db = createDatabase();
    const insert = db.prepare(`
      INSERT INTO symbols
        (id, repo, file_path, name, kind, start_line, end_line, is_exported,
         parent_id, parameter_count, return_type, is_async, content, indexed_at)
      VALUES (?, ?, ?, ?, 'function', 1, 2, 1, NULL, 0, NULL, 0, ?, 1)
    `);

    try {
      insert.run(
        'security/AuthGate.ts:1:unrelatedHandler',
        REPO,
        'security/AuthGate.ts',
        'unrelatedHandler',
        'neutral content',
      );
      initSearchIndex(db, REPO);

      const pathResults = await hybridSearch(db, REPO, 'AuthGate', 10);
      expect(pathResults.map((result) => result.name)).toContain('unrelatedHandler');
      expect(pathResults[0]?.source).toBe('bm25');

      db.exec('DROP TABLE symbols_fts');
      const fallbackResults = await hybridSearch(db, REPO, 'neutral content', 10);
      expect(fallbackResults.map((result) => result.name)).toContain('unrelatedHandler');
      expect(fallbackResults[0]?.source).toBe('like');
    } finally {
      db.close();
    }
  });

  it('indexes full routes, dynamic imports, tests, Vue symbols, and conceptual search', async () => {
    const repoPath = mkdtempSync(join(tmpdir(), 'devsync-code-intel-'));
    tempDirs.push(repoPath);

    const routeLines = Array.from(
      { length: 20 },
      (_, index) => `  app.get('/route-${index}', async () => target());`,
    ).join('\n');

    writeFileSync(
      join(repoPath, 'routes.ts'),
      [
        `export function target() { return 'indexed repository'; }`,
        'export function registerRoutes(app: any) {',
        routeLines,
        '}',
        `export async function loadIndexer() { return import('./target.js'); }`,
      ].join('\n'),
    );
    writeFileSync(
      join(repoPath, 'target.ts'),
      `export function incrementalRepositoryIndexer() { return 'ready'; }\n`,
    );
    writeFileSync(
      join(repoPath, 'routes.test.ts'),
      [
        `import { target } from './routes.js';`,
        `describe('routes', () => {`,
        `  it('returns one', () => target());`,
        `  test('returns two', () => target());`,
        `});`,
      ].join('\n'),
    );
    writeFileSync(
      join(repoPath, 'Panel.vue'),
      [
        '<template><button @click="greet">{{ label }}</button></template>',
        '<script lang="ts" setup>',
        `const label = 'Hello';`,
        'function greet() { return label; }',
        '</script>',
      ].join('\n'),
    );

    const db = createDatabase();
    try {
      await fullIndex(db, REPO, repoPath);

      const framework = detectFramework(db, REPO, repoPath);
      expect(framework.routes).toHaveLength(20);
      expect(framework.routes[19]).toMatchObject({
        method: 'GET',
        path: '/route-19',
        handlerName: 'GET /route-19',
      });

      const dependencies = getFileDependencies(db, REPO, 'target.ts');
      expect(dependencies.imported_by.map((entry) => entry.path)).toContain('routes.ts');

      const coverage = getCoverageStats(db, REPO);
      expect(coverage.totalTests).toBe(2);
      expect(coverage.totalCoveredSymbols).toBeGreaterThan(0);

      const vueSymbol = db.prepare(
        `SELECT name, start_line, is_exported FROM symbols
         WHERE repo = ? AND file_path = 'Panel.vue' AND name = 'greet'`,
      ).get(REPO) as { name: string; start_line: number; is_exported: number } | undefined;
      expect(vueSymbol).toEqual({ name: 'greet', start_line: 4, is_exported: 1 });

      const searchResults = await hybridSearch(db, REPO, 'incremental repository indexing', 10);
      expect(searchResults.some((result) => result.name === 'incrementalRepositoryIndexer')).toBe(true);

      writeFileSync(
        join(repoPath, 'routes.ts'),
        [
          `export function target() { return 'updated'; }`,
          'export function registerRoutes(app: any) {',
          `  app.get('/only-route', async () => target());`,
          '}',
        ].join('\n'),
      );
      await incrementalIndex(db, REPO, repoPath);

      const refreshedRoutes = detectFramework(db, REPO, repoPath);
      expect(refreshedRoutes.routes).toHaveLength(1);
      expect(refreshedRoutes.routes[0].path).toBe('/only-route');

      const staleRouteCount = db.prepare(
        `SELECT COUNT(*) AS count FROM symbols
         WHERE repo = ? AND kind = 'route' AND name LIKE '%/route-%'`,
      ).get(REPO) as { count: number };
      expect(staleRouteCount.count).toBe(0);
    } finally {
      db.close();
    }
  });
});
