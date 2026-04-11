import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { scanRepository } from './scanner.js';
import { hashContent } from './hasher.js';
import { parseSource } from './parser.js';
import { typescriptExtractor } from './extractors/typescript.js';
import { pythonExtractor } from './extractors/python.js';
import { getLanguageName } from './parser.js';
import { resolveImportPath, clearTsConfigCache } from './import-resolver.js';
import { resolveCalls } from './resolver.js';
import { insertSymbols, insertImports, insertRefs, insertStructuralNodes, deleteFileSymbols, getExportedSymbolNames, getImportersOf } from './storage.js';
import type { IndexResult, ExtractedCall } from './types.js';

interface FileParseResult {
  relativePath: string;
  hash: string;
  symbolCount: number;
  callerLineMap: Map<number, string>;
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
  clearTsConfigCache();

  const files = scanRepository(repoPath);
  const now = Math.floor(Date.now() / 1000);

  // Clear all existing code-intel data for this repo
  db.prepare('DELETE FROM symbols WHERE repo = ?').run(repo);
  db.prepare('DELETE FROM symbol_refs WHERE repo = ?').run(repo);
  db.prepare('DELETE FROM import_map WHERE repo = ?').run(repo);
  db.prepare('DELETE FROM file_index WHERE repo = ?').run(repo);

  let totalSymbols = 0;
  let totalImports = 0;
  const fileResults: FileParseResult[] = [];

  // Phase 1: Parse all files, extract symbols + imports
  for (const file of files) {
    const content = readFileSync(file.filePath, 'utf-8');
    const hash = hashContent(content);
    const tree = await parseSource(file.filePath, content);
    if (!tree) continue;

    const lang = getLanguageName(file.filePath);
    const extractor = lang === 'python' ? pythonExtractor : typescriptExtractor;
    const result = extractor.extract(tree, file.relativePath, content);

    // Resolve import paths
    for (const imp of result.imports) {
      imp.resolvedPath = resolveImportPath(imp.rawPath, file.filePath, repoPath);
      // Convert resolved path to relative
      if (imp.resolvedPath) {
        imp.resolvedPath = relative(repoPath, imp.resolvedPath);
      }
    }

    // Insert symbols
    const lineMap = insertSymbols(db, repo, file.relativePath, result.symbols);
    totalSymbols += result.symbols.length;

    // Insert imports
    insertImports(db, repo, file.relativePath, result.imports);
    totalImports += result.imports.filter(i => i.resolvedPath).length;

    // Store file hash
    db.prepare(`
      INSERT OR REPLACE INTO file_index (repo, file_path, content_hash, symbol_count, indexed_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(repo, file.relativePath, hash, result.symbols.length, now);

    fileResults.push({
      relativePath: file.relativePath,
      hash,
      symbolCount: result.symbols.length,
      callerLineMap: lineMap,
      calls: result.calls,
      typeEnv: result.typeEnv,
    });

    tree.delete();
  }

  // Phase 2: Resolve all calls (needs full symbol table + import map)
  let totalRefs = 0;
  for (const fr of fileResults) {
    const refs = resolveCalls(db, repo, fr.relativePath, fr.callerLineMap, fr.calls, fr.typeEnv);
    totalRefs += insertRefs(db, repo, refs);
  }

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

  // Phase 2.7: Create MEMBER_OF edges (symbol → directory community)
  const memberStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'member_of', 1.0, 0)
  `);
  db.transaction(() => {
    const allSyms = db.prepare(
      "SELECT id, file_path FROM symbols WHERE repo = ? AND kind NOT IN ('file', 'folder')"
    ).all(repo) as Array<{ id: string; file_path: string }>;
    for (const s of allSyms) {
      const dir = s.file_path.split('/').slice(0, 3).join('/');
      if (dir) { memberStmt.run(repo, s.id, dir); totalRefs++; }
    }
  })();

  // Phase 2.75: Create ACCESSES edges (field reads/writes from calls to member expressions)
  // and ENTRY_POINT edges (exported functions → file)
  const accessStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, ?, 1.0, 0)
  `);
  db.transaction(() => {
    // Entry point edges: exported functions/methods → their file
    const exported = db.prepare(
      "SELECT id, file_path FROM symbols WHERE repo = ? AND is_exported = 1 AND kind IN ('function', 'method', 'class')"
    ).all(repo) as Array<{ id: string; file_path: string }>;
    for (const e of exported) {
      accessStmt.run(repo, e.file_path, e.id, 'entry_point_of');
      totalRefs++;
    }
  })();

  // Phase 3: Insert structural nodes (file + folder hierarchy)
  // Include ALL files in repo (not just parsed ones) as File nodes
  const allScannedPaths = files.map(f => f.relativePath);
  // Also scan for non-code files (yml, json, md, css, etc.) for structural completeness
  try {
    const { readdirSync, statSync } = await import('node:fs');
    const { join: joinPath, relative: relativePath, extname: extnamePath } = await import('node:path');
    const SKIP = new Set(['node_modules','dist','.git','vendor','coverage','__pycache__','.next','.cache','.turbo','venv','.venv','env']);
    const NON_CODE_EXTS = new Set(['.yml','.yaml','.json','.md','.css','.scss','.html','.txt','.toml','.ini','.cfg','.sh','.bash','.dockerfile','.xml','.svg']);
    function walkExtra(dir: string) {
      let entries: string[];
      try { entries = readdirSync(dir); } catch { return; }
      for (const e of entries) {
        if (SKIP.has(e) || e.startsWith('.')) continue;
        const full = joinPath(dir, e);
        let stat; try { stat = statSync(full); } catch { continue; }
        if (stat.isDirectory()) walkExtra(full);
        else if (stat.isFile() && NON_CODE_EXTS.has(extnamePath(e).toLowerCase())) {
          const rel = relativePath(repoPath, full);
          if (!allScannedPaths.includes(rel)) allScannedPaths.push(rel);
        }
      }
    }
    walkExtra(repoPath);
  } catch { /* ok */ }
  const allFilePaths = allScannedPaths;
  const structural = insertStructuralNodes(db, repo, allFilePaths);
  totalSymbols += structural.fileNodes + structural.folderNodes;
  totalRefs += structural.refs;

  return {
    filesIndexed: files.length,
    filesSkipped: 0,
    filesDeleted: 0,
    symbolCount: totalSymbols,
    refCount: totalRefs,
    importCount: totalImports,
    durationMs: Date.now() - start,
  };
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
    const extractor = lang === 'python' ? pythonExtractor : typescriptExtractor;
    const result = extractor.extract(tree, file.relativePath, content);

    // Resolve imports
    for (const imp of result.imports) {
      imp.resolvedPath = resolveImportPath(imp.rawPath, file.filePath, repoPath);
      if (imp.resolvedPath) imp.resolvedPath = relative(repoPath, imp.resolvedPath);
    }

    const lineMap = insertSymbols(db, repo, file.relativePath, result.symbols);
    insertImports(db, repo, file.relativePath, result.imports);
    totalSymbols += result.symbols.length;

    // Resolve calls
    const refs = resolveCalls(db, repo, file.relativePath, lineMap, result.calls, result.typeEnv);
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
  for (const changedFile of exportChangedFiles) {
    const importers = getImportersOf(db, repo, changedFile);
    for (const importerPath of importers) {
      if (toParse.some(f => f.relativePath === importerPath)) continue; // already re-parsed
      // Delete old call refs FROM this importer and re-resolve
      db.prepare(`
        DELETE FROM symbol_refs WHERE repo = ? AND source_id IN (
          SELECT id FROM symbols WHERE repo = ? AND file_path = ?
        ) AND type = 'calls'
      `).run(repo, repo, importerPath);

      // We need the calls + typeEnv for this file, but we didn't re-parse it
      // For now, the call refs will be stale until next full re-index
      // TODO: store extracted calls in file_index for re-resolution without re-parse
    }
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
