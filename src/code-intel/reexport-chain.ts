/**
 * Re-export chain walker.
 *
 * Handles barrel files like:
 *   // index.ts
 *   export { User } from './models/user';
 *   export * from './helpers';
 *
 * When code does `import { User } from './index'`, we need to follow the chain
 * back to `./models/user` where User is actually defined.
 *
 * Without this, call resolution fails on any codebase using barrel exports.
 */
import type Database from 'better-sqlite3';

export interface ResolvedExport {
  originalName: string;
  originalFile: string;
  symbolId: string | null;
  /** Depth of re-export chain walked */
  depth: number;
}

/**
 * Resolve an imported name back to its original definition site.
 * Walks through re-export chains (`export { X } from './y'`).
 *
 * @returns The original file + symbol, or null if unresolvable.
 */
export function resolveReExport(
  db: Database.Database,
  repo: string,
  importerPath: string,
  importedName: string,
  maxDepth = 8,
): ResolvedExport | null {
  // Start: find where importedName is imported from
  const startImport = db.prepare(`
    SELECT imported_path, COALESCE(NULLIF(exported_name, ''), local_name) as original_name
    FROM import_map
    WHERE repo = ? AND importer_path = ? AND local_name = ?
    LIMIT 1
  `).get(repo, importerPath, importedName) as { imported_path: string; original_name: string } | undefined;

  if (!startImport) return null;

  let currentFile = startImport.imported_path;
  let currentName = startImport.original_name;
  let depth = 1;

  const visited = new Set<string>();

  while (depth <= maxDepth) {
    const key = `${currentFile}::${currentName}`;
    if (visited.has(key)) break; // cycle detection
    visited.add(key);

    // Is the symbol defined at currentFile?
    const defined = db.prepare(`
      SELECT id FROM symbols
      WHERE repo = ? AND file_path = ? AND name = ? AND is_exported = 1
        AND kind IN ('function', 'class', 'interface', 'method', 'variable', 'type_alias')
      LIMIT 1
    `).get(repo, currentFile, currentName) as { id: string } | undefined;

    if (defined) {
      return {
        originalName: currentName,
        originalFile: currentFile,
        symbolId: defined.id,
        depth,
      };
    }

    // Is currentFile re-exporting currentName from somewhere else?
    const reExport = db.prepare(`
      SELECT imported_path, COALESCE(NULLIF(exported_name, ''), local_name) as original_name
      FROM import_map
      WHERE repo = ? AND importer_path = ? AND (local_name = ? OR exported_name = ?)
      LIMIT 1
    `).get(repo, currentFile, currentName, currentName) as { imported_path: string; original_name: string } | undefined;

    if (!reExport) break;

    currentFile = reExport.imported_path;
    currentName = reExport.original_name;
    depth++;
  }

  return null;
}

/**
 * Batch resolve all imports in a file through re-export chains.
 * Returns a map: local name → resolved original symbol.
 */
export function resolveImportsInFile(
  db: Database.Database,
  repo: string,
  filePath: string,
): Map<string, ResolvedExport> {
  const resolutions = new Map<string, ResolvedExport>();

  const imports = db.prepare(`
    SELECT DISTINCT local_name FROM import_map
    WHERE repo = ? AND importer_path = ?
  `).all(repo, filePath) as Array<{ local_name: string }>;

  for (const { local_name } of imports) {
    const resolved = resolveReExport(db, repo, filePath, local_name);
    if (resolved) resolutions.set(local_name, resolved);
  }

  return resolutions;
}

/**
 * Build re-export edges in the database.
 *
 * Creates 'imports' refs from barrel files to their actual definition sites,
 * enabling call resolution to find symbols through barrel imports.
 */
export function buildReExportEdges(db: Database.Database, repo: string): number {
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'imports', 0.85, 1)
  `);
  const importsInFileStmt = db.prepare(`
    SELECT DISTINCT local_name FROM import_map
    WHERE repo = ? AND importer_path = ?
  `);
  const startImportStmt = db.prepare(`
    SELECT imported_path,
           COALESCE(NULLIF(exported_name, ''), local_name) AS original_name
    FROM import_map
    WHERE repo = ? AND importer_path = ? AND local_name = ?
    LIMIT 1
  `);
  const definedSymbolStmt = db.prepare(`
    SELECT id FROM symbols
    WHERE repo = ? AND file_path = ? AND name = ? AND is_exported = 1
      AND kind IN ('function', 'class', 'interface', 'method', 'variable', 'type_alias')
    LIMIT 1
  `);
  const nextReExportStmt = db.prepare(`
    SELECT imported_path,
           COALESCE(NULLIF(exported_name, ''), local_name) AS original_name
    FROM import_map
    WHERE repo = ? AND importer_path = ?
      AND (local_name = ? OR exported_name = ?)
    LIMIT 1
  `);

  // Find all importer paths
  const importers = db.prepare(`
    SELECT DISTINCT importer_path FROM import_map WHERE repo = ?
  `).all(repo) as Array<{ importer_path: string }>;

  let edgesCreated = 0;
  db.transaction(() => {
    for (const { importer_path } of importers) {
      const localNames = importsInFileStmt.all(repo, importer_path) as Array<{
        local_name: string;
      }>;
      for (const { local_name } of localNames) {
        const startImport = startImportStmt.get(
          repo,
          importer_path,
          local_name,
        ) as {
          imported_path: string;
          original_name: string;
        } | undefined;
        if (!startImport) continue;

        let currentFile = startImport.imported_path;
        let currentName = startImport.original_name;
        let depth = 1;
        let resolved: ResolvedExport | null = null;
        const visited = new Set<string>();

        while (depth <= 8) {
          const key = `${currentFile}::${currentName}`;
          if (visited.has(key)) break;
          visited.add(key);

          const defined = definedSymbolStmt.get(
            repo,
            currentFile,
            currentName,
          ) as { id: string } | undefined;
          if (defined) {
            resolved = {
              originalName: currentName,
              originalFile: currentFile,
              symbolId: defined.id,
              depth,
            };
            break;
          }

          const next = nextReExportStmt.get(
            repo,
            currentFile,
            currentName,
            currentName,
          ) as {
            imported_path: string;
            original_name: string;
          } | undefined;
          if (!next) break;
          currentFile = next.imported_path;
          currentName = next.original_name;
          depth++;
        }

        if (!resolved) continue;
        if (resolved.depth > 1 && resolved.symbolId) {
          // This import went through ≥1 re-export hops — create direct edge
          insertStmt.run(repo, importer_path, resolved.symbolId);
          edgesCreated++;
        }
      }
    }
  })();

  return edgesCreated;
}
