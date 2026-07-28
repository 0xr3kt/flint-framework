import type Database from 'better-sqlite3';
import { dirname, basename } from 'node:path';
import type {
  ExtractedSymbol,
  ExtractedImport,
  IndexedSymbolRange,
  SymbolInfo,
} from './types.js';

const now = () => Math.floor(Date.now() / 1000);

export interface FileIndexBatch {
  filePath: string;
  contentHash: string;
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
}

export function insertFilesBatch(
  db: Database.Database,
  repo: string,
  files: FileIndexBatch[],
  indexedAt = now(),
): {
  rangesByFile: Map<string, IndexedSymbolRange[]>;
  symbolCount: number;
  importCount: number;
} {
  const symbolStmt = db.prepare(`
    INSERT OR REPLACE INTO symbols
      (id, repo, file_path, name, kind, start_line, end_line, is_exported, parent_id,
       parameter_count, return_type, is_async, content, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const refStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs
      (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, ?, 1.0, 0)
  `);
  const importStmt = db.prepare(`
    INSERT OR REPLACE INTO import_map
      (repo, importer_path, imported_path, local_name, exported_name, is_default)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const fileStmt = db.prepare(`
    INSERT OR REPLACE INTO file_index
      (repo, file_path, content_hash, symbol_count, indexed_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  const rangesByFile = new Map<string, IndexedSymbolRange[]>();
  let symbolCount = 0;
  let importCount = 0;

  db.transaction(() => {
    for (const file of files) {
      const parentIds = new Map<string, string>();
      for (const symbol of file.symbols) {
        if (symbol.kind === 'class' || symbol.kind === 'interface') {
          parentIds.set(
            symbol.name,
            `${file.filePath}:${symbol.startLine}:${symbol.name}`,
          );
        }
      }

      const ranges: IndexedSymbolRange[] = [];
      for (const symbol of file.symbols) {
        const id = `${file.filePath}:${symbol.startLine}:${symbol.name}`;
        const parentId = symbol.parentName
          ? parentIds.get(symbol.parentName) ?? null
          : null;
        symbolStmt.run(
          id,
          repo,
          file.filePath,
          symbol.name,
          symbol.kind,
          symbol.startLine,
          symbol.endLine,
          symbol.isExported ? 1 : 0,
          parentId,
          symbol.params.length,
          symbol.returnType,
          symbol.isAsync ? 1 : 0,
          symbol.content,
          indexedAt,
        );
        ranges.push({
          id,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
          kind: symbol.kind,
        });
        symbolCount++;

        if (parentId) {
          const refType =
            symbol.kind === 'method' || symbol.kind === 'function'
              ? 'has_method'
              : 'has_property';
          refStmt.run(repo, parentId, id, refType);
        }
      }
      rangesByFile.set(file.filePath, ranges);

      for (const entry of file.imports) {
        if (!entry.resolvedPath) continue;
        importCount++;
        for (const binding of entry.namedBindings) {
          importStmt.run(
            repo,
            file.filePath,
            entry.resolvedPath,
            binding.local,
            binding.exported,
            binding.isDefault ? 1 : 0,
          );
        }
        if (entry.isNamespace && entry.namespaceName) {
          importStmt.run(
            repo,
            file.filePath,
            entry.resolvedPath,
            entry.namespaceName,
            null,
            0,
          );
        }
        if (entry.namedBindings.length === 0 && !entry.isNamespace) {
          importStmt.run(repo, file.filePath, entry.resolvedPath, '', null, 0);
        }
      }

      fileStmt.run(
        repo,
        file.filePath,
        file.contentHash,
        file.symbols.length,
        indexedAt,
      );
    }
  })();

  return { rangesByFile, symbolCount, importCount };
}

export function insertSymbols(
  db: Database.Database, repo: string, filePath: string, symbols: ExtractedSymbol[],
): IndexedSymbolRange[] {
  const symStmt = db.prepare(`
    INSERT OR REPLACE INTO symbols
      (id, repo, file_path, name, kind, start_line, end_line, is_exported, parent_id,
       parameter_count, return_type, is_async, content, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const refStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const symbolRanges: IndexedSymbolRange[] = [];
  const ts = now();

  // First pass: collect parent IDs
  const parentIds = new Map<string, string>();
  for (const sym of symbols) {
    if (sym.kind === 'class' || sym.kind === 'interface') {
      parentIds.set(sym.name, `${filePath}:${sym.startLine}:${sym.name}`);
    }
  }

  db.transaction(() => {
    for (const sym of symbols) {
      const id = `${filePath}:${sym.startLine}:${sym.name}`;
      const parentId = sym.parentName ? parentIds.get(sym.parentName) ?? null : null;
      symStmt.run(
        id, repo, filePath, sym.name, sym.kind,
        sym.startLine, sym.endLine, sym.isExported ? 1 : 0, parentId,
        sym.params.length, sym.returnType, sym.isAsync ? 1 : 0,
        sym.content, ts,
      );
      symbolRanges.push({
        id,
        startLine: sym.startLine,
        endLine: sym.endLine,
        kind: sym.kind,
      });

      // Create HAS_METHOD / HAS_PROPERTY refs from parent to child
      if (parentId) {
        const relType = (sym.kind === 'method' || sym.kind === 'function') ? 'has_method' : 'has_property';
        refStmt.run(repo, parentId, id, relType, 1.0, 0);
      }
    }
  })();

  return symbolRanges;
}

export function insertImports(
  db: Database.Database, repo: string, importerPath: string, imports: ExtractedImport[],
): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO import_map
      (repo, importer_path, imported_path, local_name, exported_name, is_default)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    for (const imp of imports) {
      if (!imp.resolvedPath) continue;
      for (const binding of imp.namedBindings) {
        stmt.run(repo, importerPath, imp.resolvedPath, binding.local, binding.exported, binding.isDefault ? 1 : 0);
      }
      // Namespace imports: store with empty local_name as marker
      if (imp.isNamespace && imp.namespaceName) {
        stmt.run(repo, importerPath, imp.resolvedPath, imp.namespaceName, null, 0);
      }
      // Side-effect and dynamic imports still create a file dependency even
      // though they do not bind a local symbol.
      if (imp.namedBindings.length === 0 && !imp.isNamespace) {
        stmt.run(repo, importerPath, imp.resolvedPath, '', null, 0);
      }
    }
  })();
}

export function insertRefs(
  db: Database.Database, repo: string,
  refs: Array<{ sourceId: string; targetId: string; confidence: number; tier: number }>,
): number {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'calls', ?, ?)
  `);
  let count = 0;
  db.transaction(() => {
    for (const ref of refs) {
      const result = stmt.run(repo, ref.sourceId, ref.targetId, ref.confidence, ref.tier);
      if (result.changes > 0) count++;
    }
  })();
  return count;
}

export function deleteFileSymbols(db: Database.Database, repo: string, filePath: string): void {
  db.transaction(() => {
    // Delete refs where this file's symbols are source or target
    db.prepare(`
      DELETE FROM symbol_refs WHERE repo = ? AND (
        source_id IN (SELECT id FROM symbols WHERE repo = ? AND file_path = ?)
        OR target_id IN (SELECT id FROM symbols WHERE repo = ? AND file_path = ?)
      )
    `).run(repo, repo, filePath, repo, filePath);
    db.prepare('DELETE FROM symbols WHERE repo = ? AND file_path = ?').run(repo, filePath);
    db.prepare('DELETE FROM import_map WHERE repo = ? AND importer_path = ?').run(repo, filePath);
  })();
}

export function getExportedSymbolNames(db: Database.Database, repo: string, filePath: string): string[] {
  return (db.prepare(
    'SELECT name FROM symbols WHERE repo = ? AND file_path = ? AND is_exported = 1'
  ).all(repo, filePath) as Array<{ name: string }>).map(r => r.name);
}

export function getImportersOf(db: Database.Database, repo: string, filePath: string): string[] {
  return (db.prepare(
    'SELECT DISTINCT importer_path FROM import_map WHERE repo = ? AND imported_path = ?'
  ).all(repo, filePath) as Array<{ importer_path: string }>).map(r => r.importer_path);
}

export function getSymbolsInRange(
  db: Database.Database, repo: string, filePath: string, startLine: number, endLine: number,
): SymbolInfo[] {
  return db.prepare(`
    SELECT * FROM symbols
    WHERE repo = ? AND file_path = ? AND start_line <= ? AND end_line >= ?
  `).all(repo, filePath, endLine, startLine) as any[];
}

export function getCallerCount(db: Database.Database, symbolId: string): number {
  return (db.prepare(
    "SELECT COUNT(*) as cnt FROM symbol_refs WHERE target_id = ? AND type = 'calls'"
  ).get(symbolId) as { cnt: number }).cnt;
}

export function getCallersOf(
  db: Database.Database, symbolId: string, limit = 10,
): Array<{ name: string; filePath: string; kind: string }> {
  return db.prepare(`
    SELECT s.name, s.file_path as filePath, s.kind
    FROM symbol_refs r JOIN symbols s ON s.id = r.source_id
    WHERE r.target_id = ? AND r.type = 'calls'
    LIMIT ?
  `).all(symbolId, limit) as any[];
}

export function getFileSymbols(db: Database.Database, repo: string, filePath: string): SymbolInfo[] {
  return db.prepare(
    'SELECT * FROM symbols WHERE repo = ? AND file_path = ? ORDER BY start_line'
  ).all(repo, filePath) as any[];
}

/**
 * Insert structural (file + folder) nodes and their hierarchy refs.
 * Creates:
 *   - A 'file' symbol for each file path
 *   - A 'folder' symbol for each unique directory
 *   - 'has_file' refs: folder -> file
 *   - 'defines' refs: file -> each symbol in that file
 */
export function insertStructuralNodes(
  db: Database.Database, repo: string, filePaths: string[],
): { fileNodes: number; folderNodes: number; refs: number } {
  const ts = now();
  const symStmt = db.prepare(`
    INSERT OR REPLACE INTO symbols
      (id, repo, file_path, name, kind, start_line, end_line, is_exported, parent_id,
       parameter_count, return_type, is_async, content, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const refStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const folders = new Set<string>();
  let refCount = 0;

  // Collect all unique directory paths
  for (const fp of filePaths) {
    let dir = dirname(fp);
    while (dir && dir !== '.') {
      folders.add(dir);
      dir = dirname(dir);
    }
  }

  const indexedSymbolCount = (db.prepare(`
    SELECT COUNT(*) AS count
    FROM symbols
    WHERE repo = ? AND kind != 'file' AND kind != 'folder'
  `).get(repo) as { count: number }).count;
  const insertDefines = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs
      (repo, source_id, target_id, type, confidence, resolution_tier)
    SELECT ?, file_path, id, 'defines', 1.0, 0
    FROM symbols
    WHERE repo = ? AND kind != 'file' AND kind != 'folder'
  `);

  db.transaction(() => {
    // Insert folder nodes
    for (const dirPath of folders) {
      symStmt.run(
        dirPath, repo, dirPath, basename(dirPath), 'folder',
        0, 0, 0, null,
        0, null, 0, null, ts,
      );
    }

    // Insert file nodes + has_file refs + defines refs
    for (const fp of filePaths) {
      symStmt.run(
        fp, repo, fp, basename(fp), 'file',
        1, 9999, 0, null,
        0, null, 0, null, ts,
      );

      // has_file: parent folder -> file
      const parentDir = dirname(fp);
      if (parentDir && parentDir !== '.') {
        refStmt.run(repo, parentDir, fp, 'has_file', 1.0, 0);
        refCount++;
      }

    }

    // defines: file -> each symbol in that file
    insertDefines.run(repo, repo);
    refCount += indexedSymbolCount;

    // has_file: parent folder -> child folder
    for (const dirPath of folders) {
      const parent = dirname(dirPath);
      if (parent && parent !== '.' && folders.has(parent)) {
        refStmt.run(repo, parent, dirPath, 'has_file', 1.0, 0);
        refCount++;
      }
    }
  })();

  return { fileNodes: filePaths.length, folderNodes: folders.size, refs: refCount };
}
