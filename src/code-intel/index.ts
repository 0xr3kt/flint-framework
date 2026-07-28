import type Database from 'better-sqlite3';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { scanRepository } from './scanner.js';
import { hashContent } from './hasher.js';
import { parseSource } from './parser.js';
import { parseParallel } from './parse-worker.js';
import { typescriptExtractor } from './extractors/typescript.js';
import { pythonExtractor } from './extractors/python.js';
import { vueSfcExtractor } from './extractors/vue-sfc.js';
import { getMultiLangExtractor } from './extractors/multi-lang.js';
import { getLanguageName } from './parser.js';
import { resolveImportPath, clearTsConfigCache } from './import-resolver.js';
import {
  createCallResolutionIndex,
  resolveCalls,
  resolveCallsFromIndex,
} from './resolver.js';
import {
  insertFilesBatch,
  insertSymbols,
  insertImports,
  insertRefs,
  insertStructuralNodes,
  deleteFileSymbols,
  getExportedSymbolNames,
  getImportersOf,
} from './storage.js';
import { processHeritage } from './heritage.js';
import { computeMRO } from './mro.js';
import { buildReExportEdges } from './reexport-chain.js';
import { buildTestCoverage } from './test-coverage.js';
import { detectCommunities, storeCommunities } from './community.js';
import { initSearchIndex } from './search.js';
import {
  detectFramework,
  storeRoutes,
  type FrameworkSymbolRecord,
} from './framework.js';
import type {
  IndexResult,
  ExtractedCall,
  ExtractedImport,
  ExtractedSymbol,
  IndexedSymbolRange,
} from './types.js';

interface FileParseResult {
  relativePath: string;
  hash: string;
  symbolCount: number;
  callerSymbolRanges: IndexedSymbolRange[];
  calls: ExtractedCall[];
  typeEnv: Map<string, string>;
}

interface PendingFileParse {
  relativePath: string;
  hash: string;
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
  calls: ExtractedCall[];
  typeEnv: Map<string, string>;
}

/**
 * Full index — parse all files from scratch.
 */
export async function fullIndex(
  db: Database.Database, repo: string, repoPath: string,
): Promise<IndexResult> {
  const start = Date.now();
  let stageStartedAt = start;
  const profileStage = (name: string): void => {
    if (process.env.DEVSYNC_PROFILE_INDEX === '1') {
      const now = Date.now();
      console.error(`[code-intel:profile] ${name}=${now - stageStartedAt}ms`);
      stageStartedAt = now;
    }
  };
  clearTsConfigCache();

  const files = scanRepository(repoPath);
  profileStage('scan');
  const now = Math.floor(Date.now() / 1000);

  let totalSymbols = 0;
  let totalImports = 0;
  const fileResults: FileParseResult[] = [];
  const pendingFiles: PendingFileParse[] = [];
  // Phase 1: Parse all files, extract symbols + imports
  const parsedFiles = await parseParallel(files);
  profileStage('parse');
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const parsed = parsedFiles[index];
    if (!parsed?.result) continue;
    const content = parsed.content;
    const hash = hashContent(content);
    const result = parsed.result;

    // Resolve import paths
    for (const imp of result.imports) {
      imp.resolvedPath = resolveImportPath(imp.rawPath, file.filePath, repoPath);
      // Convert resolved path to relative
      if (imp.resolvedPath) {
        imp.resolvedPath = relative(repoPath, imp.resolvedPath);
      }
    }

    pendingFiles.push({
      relativePath: file.relativePath,
      hash,
      symbols: result.symbols,
      imports: result.imports,
      calls: result.calls,
      typeEnv: result.typeEnv,
    });
  }
  profileStage('extract_imports');

  db.exec('BEGIN IMMEDIATE');
  try {
  // Replace the repository graph atomically after parsing succeeds. Keeping
  // every write in one transaction also avoids repeated WAL commits.
  db.prepare('DELETE FROM symbols WHERE repo = ?').run(repo);
  db.prepare('DELETE FROM symbol_refs WHERE repo = ?').run(repo);
  db.prepare('DELETE FROM import_map WHERE repo = ?').run(repo);
  db.prepare('DELETE FROM file_index WHERE repo = ?').run(repo);
  profileStage('clear');

  const inserted = insertFilesBatch(
    db,
    repo,
    pendingFiles.map((file) => ({
      filePath: file.relativePath,
      contentHash: file.hash,
      symbols: file.symbols,
      imports: file.imports,
    })),
    now,
  );
  totalSymbols = inserted.symbolCount;
  totalImports = inserted.importCount;

  for (const file of pendingFiles) {
    fileResults.push({
      relativePath: file.relativePath,
      hash: file.hash,
      symbolCount: file.symbols.length,
      callerSymbolRanges: inserted.rangesByFile.get(file.relativePath) ?? [],
      calls: file.calls,
      typeEnv: file.typeEnv,
    });
  }
  profileStage('batch_insert');

  // Phase 2: Resolve all calls (needs full symbol table + import map)
  let totalRefs = 0;
  if (process.env.DEVSYNC_RESOLVER_MODE === 'sql') {
    for (const fr of fileResults) {
      const refs = resolveCalls(
        db,
        repo,
        fr.relativePath,
        fr.callerSymbolRanges,
        fr.calls,
        fr.typeEnv,
      );
      totalRefs += insertRefs(db, repo, refs);
    }
  } else {
    const resolutionIndex = createCallResolutionIndex(db, repo);
    const resolvedCalls = [];
    for (const fr of fileResults) {
      resolvedCalls.push(...resolveCallsFromIndex(
        resolutionIndex,
        fr.relativePath,
        fr.callerSymbolRanges,
        fr.calls,
        fr.typeEnv,
      ));
    }
    totalRefs += insertRefs(db, repo, resolvedCalls);
  }
  profileStage('resolve_calls');

  // Phase 2.25: Build heritage edges (extends, implements, method overrides)
  const heritage = processHeritage(db, repo);
  totalRefs += heritage.heritageEdges + heritage.methodEdges;
  profileStage('heritage');

  // Phase 2.27: Compute MRO (C3 for Python, language-specific for others)
  try {
    const mro = computeMRO(db, repo);
    totalRefs += mro.overrideEdgesCreated;
  } catch { /* non-critical */ }
  profileStage('mro');

  // Phase 2.28: Walk re-export chains (barrel files → original definitions)
  try {
    totalRefs += buildReExportEdges(db, repo);
  } catch { /* non-critical */ }
  profileStage('reexports');

  // Phase 2.29: Build test coverage map (test symbols → source symbols)
  try {
    buildTestCoverage(db, repo);
  } catch { /* non-critical */ }
  profileStage('test_coverage');

  // Phase 2.5: Create import edges (file → file) + Python relative imports
  const importRefStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'imports', 1.0, 0)
  `);
  // Also create import edges from co-located files (same directory Python imports)
  const allIndexedFiles = new Set(fileResults.map(fr => fr.relativePath));
  db.transaction(() => {
    // Resolved imports from import_map
    const importRows = db.prepare('SELECT DISTINCT importer_path, imported_path FROM import_map WHERE repo = ?').all(repo) as Array<{ importer_path: string; imported_path: string }>;
    for (const imp of importRows) {
      importRefStmt.run(repo, imp.importer_path, imp.imported_path);
      totalRefs++;
    }
    // Python: resolve relative imports by matching module names to files in same package
    for (const fr of fileResults) {
      if (!fr.relativePath.endsWith('.py')) continue;
      for (const call of fr.calls) {
        if (call.callForm === 'free') {
          // Check if the called name matches a file in the same directory
          const dir = fr.relativePath.split('/').slice(0, -1).join('/');
          const candidate = dir ? `${dir}/${call.calledName}.py` : `${call.calledName}.py`;
          if (allIndexedFiles.has(candidate)) {
            importRefStmt.run(repo, fr.relativePath, candidate);
            totalRefs++;
          }
        }
      }
    }
  })();
  profileStage('import_edges');

  // Phase 2.7: Create MEMBER_OF edges (symbol → directory community)
  const memberCount = (db.prepare(`
    SELECT COUNT(*) AS count
    FROM symbols
    WHERE repo = ? AND kind NOT IN ('file', 'folder')
  `).get(repo) as { count: number }).count;
  db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    WITH first_slash AS (
      SELECT id, file_path, instr(file_path, '/') AS first_pos
      FROM symbols
      WHERE repo = ? AND kind NOT IN ('file', 'folder')
    ),
    second_slash AS (
      SELECT id, file_path, first_pos,
             CASE
               WHEN first_pos > 0
               THEN instr(substr(file_path, first_pos + 1), '/')
               ELSE 0
             END AS second_rel
      FROM first_slash
    ),
    third_slash AS (
      SELECT id, file_path, first_pos, second_rel,
             CASE
               WHEN second_rel > 0
               THEN instr(substr(file_path, first_pos + second_rel + 1), '/')
               ELSE 0
             END AS third_rel
      FROM second_slash
    )
    SELECT ?, id,
           CASE
             WHEN third_rel > 0
             THEN substr(file_path, 1, first_pos + second_rel + third_rel - 1)
             ELSE file_path
           END,
           'member_of', 1.0, 0
    FROM third_slash
    WHERE file_path != ''
  `).run(repo, repo);
  totalRefs += memberCount;
  profileStage('member_edges');

  // Phase 2.75: Create ACCESSES edges (field reads/writes from calls to member expressions)
  // and ENTRY_POINT edges (exported functions → file)
  const entryPointCount = (db.prepare(`
    SELECT COUNT(*) AS count
    FROM symbols
    WHERE repo = ? AND is_exported = 1
      AND kind IN ('function', 'method', 'class')
  `).get(repo) as { count: number }).count;
  db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    SELECT ?, file_path, id, 'entry_point_of', 1.0, 0
    FROM symbols
    WHERE repo = ? AND is_exported = 1
      AND kind IN ('function', 'method', 'class')
  `).run(repo, repo);
  totalRefs += entryPointCount;
  profileStage('entry_edges');

  // Phase 2.8: Community detection (Leiden-style modularity optimization)
  try {
    const communities = detectCommunities(db, repo);
    storeCommunities(db, repo, communities);
  } catch { /* non-critical */ }
  profileStage('communities');

  // Phase 2.85: Framework detection + route extraction
  try {
    const sourceByFile = new Map(
      parsedFiles.map((file) => [file.relativePath, file.content]),
    );
    const frameworkSymbols: FrameworkSymbolRecord[] = [];
    for (const file of pendingFiles) {
      for (const symbol of file.symbols) {
        frameworkSymbols.push({
          id: `${file.relativePath}:${symbol.startLine}:${symbol.name}`,
          name: symbol.name,
          kind: symbol.kind,
          file_path: file.relativePath,
          start_line: symbol.startLine,
          end_line: symbol.endLine,
          is_exported: symbol.isExported ? 1 : 0,
          content: symbol.content ?? null,
        });
      }
    }
    const { routes } = detectFramework(
      db,
      repo,
      repoPath,
      sourceByFile,
      frameworkSymbols,
    );
    if (routes.length > 0) {
      totalRefs += storeRoutes(db, repo, routes);
    }
  } catch { /* non-critical */ }
  profileStage('framework');

  // Phase 2.9: Build FTS5 search index
  try { initSearchIndex(db, repo); } catch { /* FTS5 may not be available */ }
  profileStage('search_index');

  // Phase 3: Insert structural nodes (file + folder hierarchy)
  // Include ALL files in repo (not just parsed ones) as File nodes
  const allScannedPaths = files.map(f => f.relativePath);
  const allScannedPathSet = new Set(allScannedPaths);
  // Also scan for non-code files (yml, json, md, css, etc.) for structural completeness
  try {
    const SKIP = new Set(['node_modules','dist','.git','vendor','coverage','__pycache__','.next','.cache','.turbo','venv','.venv','env']);
    const NON_CODE_EXTS = new Set(['.yml','.yaml','.json','.md','.css','.scss','.html','.txt','.toml','.ini','.cfg','.sh','.bash','.dockerfile','.xml','.svg']);
    function walkExtra(dir: string) {
      let entries: string[];
      try { entries = readdirSync(dir); } catch { return; }
      for (const e of entries) {
        if (SKIP.has(e) || e.startsWith('.')) continue;
        const full = join(dir, e);
        let stat; try { stat = statSync(full); } catch { continue; }
        if (stat.isDirectory()) walkExtra(full);
        else if (stat.isFile() && NON_CODE_EXTS.has(extname(e).toLowerCase())) {
          const rel = relative(repoPath, full);
          if (!allScannedPathSet.has(rel)) {
            allScannedPathSet.add(rel);
            allScannedPaths.push(rel);
          }
        }
      }
    }
    walkExtra(repoPath);
  } catch { /* ok */ }
  const allFilePaths = allScannedPaths;
  profileStage('structural_scan');
  const structural = insertStructuralNodes(db, repo, allFilePaths);
  totalSymbols += structural.fileNodes + structural.folderNodes;
  totalRefs += structural.refs;
  profileStage('structural');

  db.exec('COMMIT');
  const result = {
    filesIndexed: files.length,
    filesSkipped: 0,
    filesDeleted: 0,
    symbolCount: totalSymbols,
    refCount: totalRefs,
    importCount: totalImports,
    durationMs: Date.now() - start,
  };
  return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Incremental index — only re-parse changed files.
 */
export async function incrementalIndex(
  db: Database.Database, repo: string, repoPath: string,
): Promise<IndexResult> {
  const start = Date.now();
  clearTsConfigCache();

  const files = scanRepository(repoPath);
  const now = Math.floor(Date.now() / 1000);

  // Load existing file index
  const existing = db.prepare(
    'SELECT file_path, content_hash FROM file_index WHERE repo = ?'
  ).all(repo) as Array<{ file_path: string; content_hash: string }>;
  const existingMap = new Map(existing.map(r => [r.file_path, r.content_hash]));

  const toParse: Array<{ filePath: string; relativePath: string }> = [];
  const toDelete: string[] = [];
  const currentPaths = new Set<string>();

  for (const file of files) {
    currentPaths.add(file.relativePath);
    const content = readFileSync(file.filePath, 'utf-8');
    const hash = hashContent(content);
    const oldHash = existingMap.get(file.relativePath);

    if (!oldHash || oldHash !== hash) {
      toParse.push({ filePath: file.filePath, relativePath: file.relativePath });
    }
  }

  // Files in index but not on disk → deleted
  for (const [path] of existingMap) {
    if (!currentPaths.has(path)) toDelete.push(path);
  }

  // Delete removed files
  for (const path of toDelete) {
    deleteFileSymbols(db, repo, path);
    db.prepare('DELETE FROM file_index WHERE repo = ? AND file_path = ?').run(repo, path);
  }

  let totalSymbols = 0;
  let totalRefs = 0;
  const exportChangedFiles: string[] = [];

  // Re-parse changed files
  for (const file of toParse) {
    const content = readFileSync(file.filePath, 'utf-8');
    const hash = hashContent(content);

    // Record old exports before deletion
    const oldExports = getExportedSymbolNames(db, repo, file.relativePath);

    // Delete old data
    deleteFileSymbols(db, repo, file.relativePath);

    // Parse
    const tree = await parseSource(file.filePath, content);
    if (!tree) continue;

    const lang = getLanguageName(file.filePath);
    const extractor = lang === 'python' ? pythonExtractor
      : lang === 'vue' ? vueSfcExtractor
      : (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') ? typescriptExtractor
      : lang ? (getMultiLangExtractor(lang) ?? typescriptExtractor)
      : typescriptExtractor;
    const result = extractor.extract(tree, file.relativePath, content);

    // Resolve imports
    for (const imp of result.imports) {
      imp.resolvedPath = resolveImportPath(imp.rawPath, file.filePath, repoPath);
      if (imp.resolvedPath) imp.resolvedPath = relative(repoPath, imp.resolvedPath);
    }

    const symbolRanges = insertSymbols(db, repo, file.relativePath, result.symbols);
    insertImports(db, repo, file.relativePath, result.imports);
    totalSymbols += result.symbols.length;

    // Resolve calls
    const refs = resolveCalls(
      db,
      repo,
      file.relativePath,
      symbolRanges,
      result.calls,
      result.typeEnv,
    );
    totalRefs += insertRefs(db, repo, refs);

    // Check if exports changed → cascade
    const newExports = getExportedSymbolNames(db, repo, file.relativePath);
    if (!arraysEqual(oldExports.sort(), newExports.sort())) {
      exportChangedFiles.push(file.relativePath);
    }

    // Update file index
    db.prepare(`
      INSERT OR REPLACE INTO file_index (repo, file_path, content_hash, symbol_count, indexed_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(repo, file.relativePath, hash, result.symbols.length, now);

    tree.delete();
  }

  // Cascade: re-resolve calls in files that import changed exports
  // Strategy: re-parse the importing files (cheap since they're small in number)
  // and re-run call resolution with the updated symbol table.
  const cascadedFiles = new Set<string>();
  for (const changedFile of exportChangedFiles) {
    const importers = getImportersOf(db, repo, changedFile);
    for (const importerPath of importers) {
      if (toParse.some(f => f.relativePath === importerPath)) continue;
      cascadedFiles.add(importerPath);
    }
  }

  for (const importerPath of cascadedFiles) {
    const fullPath = `${repoPath}/${importerPath}`;
    try {
      const content = readFileSync(fullPath, 'utf-8');
      const tree = await parseSource(fullPath, content);
      if (!tree) continue;

      const lang = getLanguageName(fullPath);
      const extractor = lang === 'python' ? pythonExtractor
        : lang === 'vue' ? vueSfcExtractor
        : (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') ? typescriptExtractor
        : lang ? (getMultiLangExtractor(lang) ?? typescriptExtractor)
        : typescriptExtractor;
      const result = extractor.extract(tree, importerPath, content);

      // Rebuild lexical ranges from already-indexed symbols (symbols are unchanged).
      const symRows = db.prepare(
        `SELECT id, start_line, end_line, kind
         FROM symbols WHERE repo = ? AND file_path = ?`
      ).all(repo, importerPath) as Array<{
        id: string;
        start_line: number;
        end_line: number;
        kind: IndexedSymbolRange['kind'];
      }>;
      const symbolRanges = symRows.map((row) => ({
        id: row.id,
        startLine: row.start_line,
        endLine: row.end_line,
        kind: row.kind,
      }));

      // Delete only old call refs FROM this file
      db.prepare(`
        DELETE FROM symbol_refs WHERE repo = ? AND source_id IN (
          SELECT id FROM symbols WHERE repo = ? AND file_path = ?
        ) AND type = 'calls'
      `).run(repo, repo, importerPath);

      // Re-resolve calls with current symbol table
      const refs = resolveCalls(
        db,
        repo,
        importerPath,
        symbolRanges,
        result.calls,
        result.typeEnv,
      );
      totalRefs += insertRefs(db, repo, refs);

      tree.delete();
    } catch { /* skip unreadable */ }
  }

  if (toParse.length > 0 || toDelete.length > 0) {
    const structural = insertStructuralNodes(
      db,
      repo,
      files.map((file) => file.relativePath),
    );
    totalRefs += structural.refs;

    // Rebuild file-level import edges so side-effect and dynamic imports stay
    // accurate after files are added, changed, or removed.
    db.prepare("DELETE FROM symbol_refs WHERE repo = ? AND type = 'imports'").run(repo);
    const importRefStmt = db.prepare(`
      INSERT OR IGNORE INTO symbol_refs
        (repo, source_id, target_id, type, confidence, resolution_tier)
      VALUES (?, ?, ?, 'imports', 1.0, 0)
    `);
    const importRows = db.prepare(
      'SELECT DISTINCT importer_path, imported_path FROM import_map WHERE repo = ?',
    ).all(repo) as Array<{ importer_path: string; imported_path: string }>;
    db.transaction(() => {
      for (const entry of importRows) {
        totalRefs += importRefStmt.run(repo, entry.importer_path, entry.imported_path).changes;
      }
    })();

    try {
      totalRefs += processHeritage(db, repo).heritageEdges;
      totalRefs += computeMRO(db, repo).overrideEdgesCreated;
      totalRefs += buildReExportEdges(db, repo);
    } catch { /* derived graph updates are best effort */ }

    try {
      buildTestCoverage(db, repo);
    } catch { /* test mapping is non-critical */ }

    try {
      const { routes } = detectFramework(db, repo, repoPath);
      totalRefs += storeRoutes(db, repo, routes);
    } catch { /* framework detection is non-critical */ }

    try {
      const communities = detectCommunities(db, repo);
      storeCommunities(db, repo, communities);
    } catch { /* community detection is non-critical */ }

    try {
      initSearchIndex(db, repo);
    } catch { /* FTS5 may not be available */ }
  }

  return {
    filesIndexed: toParse.length,
    filesSkipped: files.length - toParse.length,
    filesDeleted: toDelete.length,
    symbolCount: totalSymbols,
    refCount: totalRefs,
    importCount: 0,
    durationMs: Date.now() - start,
  };
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
