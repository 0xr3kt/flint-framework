import type Database from 'better-sqlite3';
import type { ExtractedCall, IndexedSymbolRange } from './types.js';
import { resolveReExport } from './reexport-chain.js';

interface ResolvedCall {
  sourceId: string;
  targetId: string;
  confidence: number;
  tier: number;
}

interface ResolutionSymbol {
  id: string;
  filePath: string;
  name: string;
  kind: string;
  parentId: string | null;
  parameterCount: number;
  isExported: boolean;
  ordinal: number;
}

interface ResolutionImport {
  importerPath: string;
  importedPath: string;
  localName: string;
  exportedName: string | null;
}

interface ResolutionRef {
  sourceId: string;
  targetId: string;
  type: string;
}

function compositeKey(...parts: string[]): string {
  return parts.join('\0');
}

function appendToMap<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

/**
 * Repository-wide lookup tables for full indexing.
 *
 * The SQL resolver below remains useful for small incremental updates, but a
 * cold full build previously executed several SQLite queries for every call
 * expression. Loading the same rows once turns those repeated scans into map
 * lookups without changing the resolution tiers.
 */
export class CallResolutionIndex {
  private readonly symbolsById = new Map<string, ResolutionSymbol>();
  private readonly symbolsByName = new Map<string, ResolutionSymbol[]>();
  private readonly symbolsByFileName = new Map<string, ResolutionSymbol[]>();
  private readonly methodsByParentName = new Map<string, ResolutionSymbol[]>();
  private readonly classesByName = new Map<string, ResolutionSymbol[]>();
  private readonly exportedClassesByName = new Map<string, ResolutionSymbol[]>();
  private readonly importsByFileLocal = new Map<string, ResolutionImport[]>();
  private readonly importsByFileBinding = new Map<string, ResolutionImport[]>();
  private readonly refsBySourceType = new Map<string, ResolutionRef[]>();
  private readonly refsByTargetType = new Map<string, ResolutionRef[]>();
  private readonly methodsOnTypeCache = new Map<string, ResolutionSymbol[]>();
  private readonly ancestorMethodCache = new Map<string, ResolutionSymbol | null>();
  private readonly interfaceMethodCache = new Map<string, ResolutionSymbol | null>();
  private readonly sameParentMethodCache = new Map<string, ResolutionSymbol[]>();
  private readonly importedSymbolsCache = new Map<string, ResolutionSymbol[]>();
  private readonly namespaceSymbolCache = new Map<string, ResolutionSymbol | null>();
  private readonly sameFileSymbolsCache = new Map<string, ResolutionSymbol[]>();
  private readonly reExportCache = new Map<
    string,
    { symbol: ResolutionSymbol; depth: number } | null
  >();

  constructor(
    symbols: ResolutionSymbol[],
    imports: ResolutionImport[],
    refs: ResolutionRef[],
  ) {
    for (const symbol of symbols) {
      this.symbolsById.set(symbol.id, symbol);
      appendToMap(this.symbolsByName, symbol.name, symbol);
      appendToMap(
        this.symbolsByFileName,
        compositeKey(symbol.filePath, symbol.name),
        symbol,
      );
      if (
        symbol.parentId &&
        (symbol.kind === 'function' || symbol.kind === 'method')
      ) {
        appendToMap(
          this.methodsByParentName,
          compositeKey(symbol.parentId, symbol.name),
          symbol,
        );
      }
      if (symbol.kind === 'class' || symbol.kind === 'interface') {
        appendToMap(this.classesByName, symbol.name, symbol);
      }
      if (symbol.kind === 'class' && symbol.isExported) {
        appendToMap(this.exportedClassesByName, symbol.name, symbol);
      }
    }

    for (const entry of imports) {
      appendToMap(
        this.importsByFileLocal,
        compositeKey(entry.importerPath, entry.localName),
        entry,
      );
      appendToMap(
        this.importsByFileBinding,
        compositeKey(entry.importerPath, entry.localName),
        entry,
      );
      if (entry.exportedName && entry.exportedName !== entry.localName) {
        appendToMap(
          this.importsByFileBinding,
          compositeKey(entry.importerPath, entry.exportedName),
          entry,
        );
      }
    }

    this.addRefs(refs);
  }

  addRefs(refs: ResolutionRef[]): void {
    for (const ref of refs) {
      appendToMap(
        this.refsBySourceType,
        compositeKey(ref.sourceId, ref.type),
        ref,
      );
      appendToMap(
        this.refsByTargetType,
        compositeKey(ref.targetId, ref.type),
        ref,
      );
    }
    if (refs.length > 0) {
      this.ancestorMethodCache.clear();
      this.interfaceMethodCache.clear();
    }
  }

  methodOnType(typeName: string, methodName: string): ResolutionSymbol[] {
    const key = compositeKey(typeName, methodName);
    const cached = this.methodsOnTypeCache.get(key);
    if (cached) return cached;
    const parentIds = new Set(
      (this.classesByName.get(typeName) ?? []).map((parent) => parent.id),
    );
    const methods = (this.symbolsByName.get(methodName) ?? [])
      .filter((symbol) => symbol.parentId && parentIds.has(symbol.parentId));
    this.methodsOnTypeCache.set(key, methods);
    return methods;
  }

  ancestorMethod(typeName: string, methodName: string): ResolutionSymbol | null {
    const key = compositeKey(typeName, methodName);
    if (this.ancestorMethodCache.has(key)) {
      return this.ancestorMethodCache.get(key) ?? null;
    }
    const ancestorIds = new Set<string>();
    for (const source of this.classesByName.get(typeName) ?? []) {
      for (const type of ['extends', 'implements', 'calls']) {
        for (const ref of this.refsBySourceType.get(compositeKey(source.id, type)) ?? []) {
          ancestorIds.add(ref.targetId);
        }
      }
    }
    const method = (this.symbolsByName.get(methodName) ?? []).find(
      (symbol) =>
        symbol.parentId !== null &&
        ancestorIds.has(symbol.parentId) &&
        (symbol.kind === 'function' || symbol.kind === 'method'),
    ) ?? null;
    this.ancestorMethodCache.set(key, method);
    return method;
  }

  interfaceMethod(interfaceName: string, methodName: string): ResolutionSymbol | null {
    const key = compositeKey(interfaceName, methodName);
    if (this.interfaceMethodCache.has(key)) {
      return this.interfaceMethodCache.get(key) ?? null;
    }
    const interfaces = (this.classesByName.get(interfaceName) ?? [])
      .filter((symbol) => symbol.kind === 'interface');
    const implementorIds = new Set<string>();
    for (const iface of interfaces) {
      for (const type of ['implements', 'calls']) {
        for (const ref of this.refsByTargetType.get(compositeKey(iface.id, type)) ?? []) {
          implementorIds.add(ref.sourceId);
        }
      }
    }
    const method = (this.symbolsByName.get(methodName) ?? []).find(
      (symbol) =>
        symbol.parentId !== null &&
        implementorIds.has(symbol.parentId) &&
        (symbol.kind === 'function' || symbol.kind === 'method'),
    ) ?? null;
    this.interfaceMethodCache.set(key, method);
    return method;
  }

  sameParentMethod(sourceId: string, methodName: string): ResolutionSymbol[] {
    const key = compositeKey(sourceId, methodName);
    const cached = this.sameParentMethodCache.get(key);
    if (cached) return cached;
    const parentId = this.symbolsById.get(sourceId)?.parentId;
    if (!parentId) return [];
    const methods =
      this.methodsByParentName.get(compositeKey(parentId, methodName)) ?? [];
    this.sameParentMethodCache.set(key, methods);
    return methods;
  }

  importedSymbols(filePath: string, localName: string): ResolutionSymbol[] {
    const key = compositeKey(filePath, localName);
    const cached = this.importedSymbolsCache.get(key);
    if (cached) return cached;
    const symbols: ResolutionSymbol[] = [];
    for (const entry of this.importsByFileLocal.get(
      compositeKey(filePath, localName),
    ) ?? []) {
      const originalName = entry.exportedName || entry.localName;
      symbols.push(
        ...(this.symbolsByFileName.get(
          compositeKey(entry.importedPath, originalName),
        ) ?? []),
      );
    }
    symbols.sort((left, right) => left.ordinal - right.ordinal);
    this.importedSymbolsCache.set(key, symbols);
    return symbols;
  }

  namespaceSymbol(
    filePath: string,
    bindingName: string,
    symbolName: string,
  ): ResolutionSymbol | null {
    const cacheKey = compositeKey(filePath, bindingName, symbolName);
    if (this.namespaceSymbolCache.has(cacheKey)) {
      return this.namespaceSymbolCache.get(cacheKey) ?? null;
    }
    for (const entry of this.importsByFileBinding.get(
      compositeKey(filePath, bindingName),
    ) ?? []) {
      const symbol = this.symbolsByFileName.get(
        compositeKey(entry.importedPath, symbolName),
      )?.find((candidate) => candidate.isExported);
      if (symbol) {
        this.namespaceSymbolCache.set(cacheKey, symbol);
        return symbol;
      }
    }
    this.namespaceSymbolCache.set(cacheKey, null);
    return null;
  }

  sameFileSymbols(filePath: string, name: string): ResolutionSymbol[] {
    const key = compositeKey(filePath, name);
    const cached = this.sameFileSymbolsCache.get(key);
    if (cached) return cached;
    const symbols = (this.symbolsByFileName.get(key) ?? [])
      .filter((symbol) => symbol.kind === 'function' || symbol.kind === 'method');
    this.sameFileSymbolsCache.set(key, symbols);
    return symbols;
  }

  uniqueExportedClass(name: string): ResolutionSymbol | null {
    const matches = this.exportedClassesByName.get(name) ?? [];
    return matches.length === 1 ? matches[0] : null;
  }

  resolveReExport(
    importerPath: string,
    importedName: string,
    maxDepth = 8,
  ): { symbol: ResolutionSymbol; depth: number } | null {
    const cacheKey = compositeKey(importerPath, importedName, String(maxDepth));
    if (this.reExportCache.has(cacheKey)) {
      return this.reExportCache.get(cacheKey) ?? null;
    }
    const start = this.importsByFileLocal.get(
      compositeKey(importerPath, importedName),
    )?.[0];
    if (!start) {
      this.reExportCache.set(cacheKey, null);
      return null;
    }

    let currentFile = start.importedPath;
    let currentName = start.exportedName || start.localName;
    const visited = new Set<string>();

    for (let depth = 1; depth <= maxDepth; depth++) {
      const key = compositeKey(currentFile, currentName);
      if (visited.has(key)) {
        this.reExportCache.set(cacheKey, null);
        return null;
      }
      visited.add(key);

      const defined = this.symbolsByFileName.get(key)?.find(
        (symbol) =>
          symbol.isExported &&
          ['function', 'class', 'interface', 'method', 'variable', 'type_alias']
            .includes(symbol.kind),
      );
      if (defined) {
        const result = { symbol: defined, depth };
        this.reExportCache.set(cacheKey, result);
        return result;
      }

      const next = this.importsByFileBinding.get(key)?.[0];
      if (!next) {
        this.reExportCache.set(cacheKey, null);
        return null;
      }
      currentFile = next.importedPath;
      currentName = next.exportedName || next.localName;
    }

    this.reExportCache.set(cacheKey, null);
    return null;
  }
}

export function createCallResolutionIndex(
  db: Database.Database,
  repo: string,
): CallResolutionIndex {
  const symbols = db.prepare(`
    SELECT id, file_path, name, kind, parent_id, parameter_count, is_exported
    FROM symbols
    WHERE repo = ?
    ORDER BY rowid
  `).all(repo) as Array<{
    id: string;
    file_path: string;
    name: string;
    kind: string;
    parent_id: string | null;
    parameter_count: number;
    is_exported: number;
  }>;
  const imports = db.prepare(`
    SELECT importer_path, imported_path, local_name, exported_name
    FROM import_map
    WHERE repo = ?
    ORDER BY rowid
  `).all(repo) as Array<{
    importer_path: string;
    imported_path: string;
    local_name: string;
    exported_name: string | null;
  }>;
  const refs = db.prepare(`
    SELECT source_id, target_id, type
    FROM symbol_refs
    WHERE repo = ?
    ORDER BY id
  `).all(repo) as Array<{
    source_id: string;
    target_id: string;
    type: string;
  }>;

  return new CallResolutionIndex(
    symbols.map((symbol, ordinal) => ({
      id: symbol.id,
      filePath: symbol.file_path,
      name: symbol.name,
      kind: symbol.kind,
      parentId: symbol.parent_id,
      parameterCount: symbol.parameter_count,
      isExported: symbol.is_exported === 1,
      ordinal,
    })),
    imports.map((entry) => ({
      importerPath: entry.importer_path,
      importedPath: entry.imported_path,
      localName: entry.local_name,
      exportedName: entry.exported_name,
    })),
    refs.map((ref) => ({
      sourceId: ref.source_id,
      targetId: ref.target_id,
      type: ref.type,
    })),
  );
}

function selectByArity(
  symbols: ResolutionSymbol[],
  argCount: number,
): { symbol: ResolutionSymbol; exact: boolean } | null {
  if (symbols.length === 0) return null;
  const exact = symbols.find((symbol) => symbol.parameterCount === argCount);
  if (exact) return { symbol: exact, exact: true };
  return { symbol: symbols[0], exact: false };
}

export function resolveCallsFromIndex(
  index: CallResolutionIndex,
  filePath: string,
  callerSymbolRanges: IndexedSymbolRange[],
  calls: ExtractedCall[],
  typeEnv: Map<string, string>,
): ResolvedCall[] {
  const resolved: ResolvedCall[] = [];

  for (const call of calls) {
    const sourceId = findContainingSymbol(callerSymbolRanges, call.line);
    if (!sourceId) continue;

    let targetId: string | null = null;
    let confidence = 0;
    let tier = -1;

    if (call.callForm === 'member' && call.receiverType) {
      const methods = index.methodOnType(call.receiverType, call.calledName);
      const method = methods[0];
      if (method) {
        targetId = method.id;
        confidence = 0.95;
        tier = 0;
      }

      if (!targetId) {
        const method = index.ancestorMethod(call.receiverType, call.calledName);
        if (method) {
          targetId = method.id;
          confidence = 0.85;
          tier = 0;
        }
      }

      if (!targetId) {
        const method = index.interfaceMethod(call.receiverType, call.calledName);
        if (method) {
          targetId = method.id;
          confidence = 0.70;
          tier = 0;
        }
      }
    }

    if (!targetId && call.callForm === 'member' && call.receiverName) {
      if (call.receiverName === 'self' || call.receiverName === 'this') {
        const methods = index.sameParentMethod(sourceId, call.calledName);
        const exact = methods.find(
          (method) => method.parameterCount === call.argCount,
        );
        const method = exact ?? (methods.length === 1 ? methods[0] : null);
        if (method) {
          targetId = method.id;
          confidence = exact ? 0.96 : 0.92;
          tier = 0;
        }
      }

      const inferredType = typeEnv.get(call.receiverName);
      if (!targetId && inferredType) {
        const methods = index.methodOnType(inferredType, call.calledName);
        const selected = selectByArity(methods, call.argCount);
        if (selected) {
          targetId = selected.symbol.id;
          confidence = methods.length === 1 ? 0.92 : selected.exact ? 0.91 : 0.83;
          tier = 0;
        }

        if (!targetId) {
          const method = index.ancestorMethod(inferredType, call.calledName);
          if (method) {
            targetId = method.id;
            confidence = 0.80;
            tier = 0;
          }
        }

        if (!targetId) {
          const method = index.interfaceMethod(inferredType, call.calledName);
          if (method) {
            targetId = method.id;
            confidence = 0.65;
            tier = 0;
          }
        }
      }

      if (!targetId) {
        const symbol = index.namespaceSymbol(
          filePath,
          call.receiverName,
          call.calledName,
        );
        if (symbol) {
          targetId = symbol.id;
          confidence = 0.90;
          tier = 1;
        }
      }
    }

    if (!targetId && (call.callForm === 'free' || call.callForm === 'constructor')) {
      const imported = index.importedSymbols(filePath, call.calledName);
      if (imported.length === 0) {
        const reExport = index.resolveReExport(filePath, call.calledName);
        if (reExport) {
          targetId = reExport.symbol.id;
          confidence = Math.max(0.80, 0.90 - 0.03 * reExport.depth);
          tier = 1;
        }
      }

      if (!targetId) {
        const selected = selectByArity(imported, call.argCount);
        if (selected) {
          targetId = selected.symbol.id;
          confidence = imported.length === 1 ? 0.90 : selected.exact ? 0.92 : 0.85;
          tier = 1;
        }
      }
    }

    if (!targetId) {
      const sameFile = index.sameFileSymbols(filePath, call.calledName);
      const selected = selectByArity(sameFile, call.argCount);
      if (selected) {
        targetId = selected.symbol.id;
        confidence = sameFile.length === 1 ? 0.85 : selected.exact ? 0.88 : 0.80;
        tier = 2;
      }
    }

    if (!targetId && call.callForm === 'constructor') {
      const symbol = index.uniqueExportedClass(call.calledName);
      if (symbol) {
        targetId = symbol.id;
        confidence = 0.65;
        tier = 3;
      }
    }

    if (targetId && targetId !== sourceId) {
      resolved.push({ sourceId, targetId, confidence, tier });
    }
  }

  index.addRefs(
    resolved.map((ref) => ({
      sourceId: ref.sourceId,
      targetId: ref.targetId,
      type: 'calls',
    })),
  );
  return resolved;
}

/**
 * Resolve extracted calls to symbol IDs using enhanced multi-tier resolution.
 *
 * Resolution tiers:
 *   0 — typed receiver: obj.method() where obj's type is known → method on that class
 *   0b — MRO walk: if not found on direct class, walk inheritance chain
 *   0c — interface dispatch: find implementations of interface methods
 *   1 — imported symbol: free call matching an import binding
 *   1b — arity disambiguation: multiple matches → pick by parameter count
 *   2 — same-file: function/method defined in same file
 *   3 — unique global constructor: last-resort class resolution
 */
export function resolveCalls(
  db: Database.Database,
  repo: string,
  filePath: string,
  callerSymbolRanges: IndexedSymbolRange[],
  calls: ExtractedCall[],
  typeEnv: Map<string, string>,
): ResolvedCall[] {
  const resolved: ResolvedCall[] = [];

  // ── Prepared statements ──────────────────────────────────────────────────

  // Tier 0: method on specific class/interface
  const stmtTier0 = db.prepare(`
    SELECT s.id FROM symbols s
    WHERE s.repo = ? AND s.name = ? AND s.parent_id IN (
      SELECT id FROM symbols WHERE repo = ? AND name = ? AND kind IN ('class', 'interface')
    ) LIMIT 1
  `);

  // Tier 0 with arity: disambiguate overloaded methods
  const stmtTier0Arity = db.prepare(`
    SELECT s.id, s.parameter_count FROM symbols s
    WHERE s.repo = ? AND s.name = ? AND s.parent_id IN (
      SELECT id FROM symbols WHERE repo = ? AND name = ? AND kind IN ('class', 'interface')
    )
  `);

  // MRO walk: find method on any ancestor class (walk extends/implements edges)
  const stmtAncestorMethod = db.prepare(`
    SELECT s.id FROM symbols s
    WHERE s.repo = ? AND s.name = ?
      AND s.parent_id IN (
        SELECT sr.target_id FROM symbol_refs sr
        WHERE sr.repo = ? AND sr.source_id IN (
          SELECT id FROM symbols WHERE repo = ? AND name = ? AND kind IN ('class', 'interface')
        ) AND sr.type IN ('extends', 'implements', 'calls')
      )
      AND s.kind IN ('function', 'method')
    LIMIT 1
  `);

  // Interface dispatch: find classes that implement interface, get their matching method
  const stmtInterfaceDispatch = db.prepare(`
    SELECT s.id FROM symbols s
    WHERE s.repo = ? AND s.name = ? AND s.kind IN ('function', 'method')
      AND s.parent_id IN (
        SELECT sr.source_id FROM symbol_refs sr
        JOIN symbols iface ON iface.id = sr.target_id
        WHERE sr.repo = ? AND sr.type IN ('implements', 'calls')
          AND iface.name = ? AND iface.kind = 'interface'
      )
    LIMIT 1
  `);

  // Tier 1: imported symbol
  const stmtTier1 = db.prepare(`
    SELECT s.id FROM import_map im
    JOIN symbols s ON s.repo = im.repo AND s.file_path = im.imported_path
      AND s.name = COALESCE(NULLIF(im.exported_name, ''), im.local_name)
    WHERE im.repo = ? AND im.importer_path = ? AND im.local_name = ?
    LIMIT 1
  `);

  // Tier 1 with arity: all imported matches for disambiguation
  const stmtTier1All = db.prepare(`
    SELECT s.id, s.parameter_count FROM import_map im
    JOIN symbols s ON s.repo = im.repo AND s.file_path = im.imported_path
      AND s.name = COALESCE(NULLIF(im.exported_name, ''), im.local_name)
    WHERE im.repo = ? AND im.importer_path = ? AND im.local_name = ?
  `);

  // Tier 2: same-file function
  const stmtTier2 = db.prepare(`
    SELECT id FROM symbols
    WHERE repo = ? AND file_path = ? AND name = ? AND kind IN ('function', 'method')
    LIMIT 1
  `);

  // Tier 2 with arity
  const stmtTier2All = db.prepare(`
    SELECT id, parameter_count FROM symbols
    WHERE repo = ? AND file_path = ? AND name = ? AND kind IN ('function', 'method')
  `);

  // self.method() / this.method(): resolve against the lexical class of the
  // caller. This is stronger than type inference because the parent relation
  // is established directly by the parser.
  const stmtSameParentMethod = db.prepare(`
    SELECT target.id, target.parameter_count
    FROM symbols source
    JOIN symbols target ON target.parent_id = source.parent_id
    WHERE source.id = ?
      AND source.repo = ?
      AND source.parent_id IS NOT NULL
      AND target.repo = ?
      AND target.name = ?
      AND target.kind IN ('function', 'method')
  `);

  // Tier 3: unique exported class. Free calls never use a repository-wide
  // name guess because common names such as update(), get(), and run() create
  // convincing but unrelated cross-file edges.
  const stmtUniqueGlobalClass = db.prepare(`
    SELECT MIN(id) AS id, COUNT(*) AS match_count FROM symbols
    WHERE repo = ? AND name = ? AND is_exported = 1 AND kind = 'class'
  `);

  // Namespace member: obj.method where obj is a namespace import → find method in that file
  const stmtNamespaceMember = db.prepare(`
    SELECT s.id FROM import_map im
    JOIN symbols s ON s.repo = im.repo AND s.file_path = im.imported_path AND s.name = ?
    WHERE im.repo = ? AND im.importer_path = ? AND (im.local_name = ? OR im.exported_name = ?)
      AND s.is_exported = 1
    LIMIT 1
  `);

  // ── Resolve each call ────────────────────────────────────────────────────

  for (const call of calls) {
    const sourceId = findContainingSymbol(callerSymbolRanges, call.line);
    if (!sourceId) continue;

    let targetId: string | null = null;
    let confidence = 0;
    let tier = -1;

    // ── Tier 0: Direct method call with typed receiver ──────────────────
    if (call.callForm === 'member' && call.receiverType) {
      // Try exact match first
      const row = stmtTier0.get(repo, call.calledName, repo, call.receiverType) as { id: string } | undefined;
      if (row) {
        targetId = row.id;
        confidence = 0.95;
        tier = 0;
      } else {
        // Arity disambiguation: multiple methods with same name on receiver type
        const rows = stmtTier0Arity.all(repo, call.calledName, repo, call.receiverType) as Array<{ id: string; parameter_count: number }>;
        if (rows.length > 1) {
          const match = rows.find(r => r.parameter_count === call.argCount);
          if (match) { targetId = match.id; confidence = 0.93; tier = 0; }
          else { targetId = rows[0].id; confidence = 0.85; tier = 0; }
        } else if (rows.length === 1) {
          targetId = rows[0].id;
          confidence = 0.95;
          tier = 0;
        }
      }

      // MRO walk: check ancestor classes (inheritance chain)
      if (!targetId) {
        const row = stmtAncestorMethod.get(repo, call.calledName, repo, repo, call.receiverType) as { id: string } | undefined;
        if (row) { targetId = row.id; confidence = 0.85; tier = 0; }
      }

      // Interface dispatch: receiver is an interface → find implementing class method
      if (!targetId) {
        const row = stmtInterfaceDispatch.get(repo, call.calledName, repo, call.receiverType) as { id: string } | undefined;
        if (row) { targetId = row.id; confidence = 0.70; tier = 0; }
      }
    }

    // ── Tier 0 fallback: receiver name → infer type from typeEnv ────────
    if (!targetId && call.callForm === 'member' && call.receiverName) {
      if (call.receiverName === 'self' || call.receiverName === 'this') {
        const rows = stmtSameParentMethod.all(
          sourceId,
          repo,
          repo,
          call.calledName,
        ) as Array<{ id: string; parameter_count: number }>;
        const match = rows.find((row) => row.parameter_count === call.argCount);
        const resolvedMethod = match ?? (rows.length === 1 ? rows[0] : null);
        if (resolvedMethod) {
          targetId = resolvedMethod.id;
          confidence = match ? 0.96 : 0.92;
          tier = 0;
        }
      }

      const inferredType = typeEnv.get(call.receiverName);
      if (!targetId && inferredType) {
        const rows = stmtTier0Arity.all(repo, call.calledName, repo, inferredType) as Array<{ id: string; parameter_count: number }>;
        if (rows.length > 1) {
          const match = rows.find(r => r.parameter_count === call.argCount);
          if (match) { targetId = match.id; confidence = 0.91; tier = 0; }
          else { targetId = rows[0].id; confidence = 0.83; tier = 0; }
        } else if (rows.length === 1) {
          targetId = rows[0].id;
          confidence = 0.92;
          tier = 0;
        }

        // MRO + interface dispatch with inferred type
        if (!targetId) {
          const row = stmtAncestorMethod.get(repo, call.calledName, repo, repo, inferredType) as { id: string } | undefined;
          if (row) { targetId = row.id; confidence = 0.80; tier = 0; }
        }
        if (!targetId) {
          const row = stmtInterfaceDispatch.get(repo, call.calledName, repo, inferredType) as { id: string } | undefined;
          if (row) { targetId = row.id; confidence = 0.65; tier = 0; }
        }
      }

      // Namespace member access: import * as ns from './file'; ns.method()
      if (!targetId) {
        const row = stmtNamespaceMember.get(
          call.calledName, repo, filePath, call.receiverName, call.receiverName,
        ) as { id: string } | undefined;
        if (row) { targetId = row.id; confidence = 0.90; tier = 1; }
      }
    }

    // ── Tier 1: Imported symbol with arity disambiguation ───────────────
    if (!targetId && (call.callForm === 'free' || call.callForm === 'constructor')) {
      const rows = stmtTier1All.all(repo, filePath, call.calledName) as Array<{ id: string; parameter_count: number }>;

      // ── Tier 1b: Re-export chain walk (barrel imports) ────────────
      // If direct import match fails, follow barrel file chains to original
      if (rows.length === 0) {
        const reExport = resolveReExport(db, repo, filePath, call.calledName);
        if (reExport?.symbolId) {
          targetId = reExport.symbolId;
          confidence = Math.max(0.80, 0.90 - 0.03 * reExport.depth);
          tier = 1;
        }
      }

      if (!targetId && rows.length > 1) {
        const match = rows.find(r => r.parameter_count === call.argCount);
        if (match) { targetId = match.id; confidence = 0.92; tier = 1; }
        else { targetId = rows[0].id; confidence = 0.85; tier = 1; }
      } else if (!targetId && rows.length === 1) {
        targetId = rows[0].id;
        confidence = 0.90;
        tier = 1;
      }
    }

    // ── Tier 2: Same-file function with arity disambiguation ────────────
    if (!targetId) {
      const rows = stmtTier2All.all(repo, filePath, call.calledName) as Array<{ id: string; parameter_count: number }>;
      if (rows.length > 1) {
        const match = rows.find(r => r.parameter_count === call.argCount);
        if (match) { targetId = match.id; confidence = 0.88; tier = 2; }
        else { targetId = rows[0].id; confidence = 0.80; tier = 2; }
      } else if (rows.length === 1) {
        targetId = rows[0].id;
        confidence = 0.85;
        tier = 2;
      }
    }

    // ── Tier 3: unique global constructor ────────────────────────────────
    if (!targetId && call.callForm === 'constructor') {
      const row = stmtUniqueGlobalClass.get(repo, call.calledName) as {
        id: string | null;
        match_count: number;
      };
      if (row.match_count === 1 && row.id) {
        targetId = row.id;
        confidence = 0.65;
        tier = 3;
      }
    }

    if (targetId && targetId !== sourceId) {
      resolved.push({ sourceId, targetId, confidence, tier });
    }
  }

  return resolved;
}

/**
 * Find the symbol ID that contains the given line number.
 */
const CALLABLE_KINDS = new Set(['function', 'method', 'component', 'test']);

function findContainingSymbol(ranges: IndexedSymbolRange[], line: number): string | null {
  let best: IndexedSymbolRange | null = null;
  let bestSpan = Number.POSITIVE_INFINITY;

  for (const range of ranges) {
    if (
      !CALLABLE_KINDS.has(range.kind)
      || range.startLine > line
      || range.endLine < line
    ) {
      continue;
    }

    const span = range.endLine - range.startLine;
    if (
      span < bestSpan
      || (span === bestSpan && range.startLine > (best?.startLine ?? -1))
    ) {
      best = range;
      bestSpan = span;
    }
  }

  return best?.id ?? null;
}
