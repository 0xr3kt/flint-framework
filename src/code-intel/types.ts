// ── Stored types (match SQLite schema) ─────────────────────────────────────

export interface SymbolInfo {
  id: string;
  repo: string;
  filePath: string;
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  isExported: boolean;
  parentId: string | null;
  parameterCount: number;
  returnType: string | null;
  isAsync: boolean;
  content: string | null;
  indexedAt: number;
}

export type SymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type_alias'
  | 'variable'
  | 'component'
  | 'route'
  | 'test'
  | 'file'
  | 'folder';

export interface SymbolRef {
  id: number;
  repo: string;
  sourceId: string;
  targetId: string;
  type: RefType;
  confidence: number;
  resolutionTier: number | null;
}

export type RefType =
  | 'calls' | 'imports' | 'extends' | 'implements'
  | 'has_method' | 'has_property' | 'has_file' | 'defines'
  | 'member_of' | 'entry_point_of' | 'accesses'
  | 'method_overrides' | 'method_implements'
  | 'handles_route';

export interface ImportEntry {
  repo: string;
  importerPath: string;
  importedPath: string;
  localName: string;
  exportedName: string | null;
  isDefault: boolean;
}

export interface FileIndexEntry {
  filePath: string;
  repo: string;
  contentHash: string;
  symbolCount: number;
  indexedAt: number;
}

// ── Extraction types (from parser) ─────────────────────────────────────────

export interface ParamInfo {
  name: string;
  type: string | null;
  isOptional: boolean;
  isRest: boolean;
}

export interface ExtractedSymbol {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  isExported: boolean;
  parentName: string | null;
  params: ParamInfo[];
  returnType: string | null;
  isAsync: boolean;
  content: string | null;
}

/**
 * Indexed source range used to assign call sites to their lexical owner.
 * Keeping the complete range avoids attributing calls to the nearest
 * preceding variable or type member.
 */
export interface IndexedSymbolRange {
  id: string;
  startLine: number;
  endLine: number;
  kind: SymbolKind;
}

export interface NamedBinding {
  local: string;
  exported: string;
  isDefault: boolean;
}

export interface ExtractedImport {
  rawPath: string;
  resolvedPath: string | null;
  namedBindings: NamedBinding[];
  isNamespace: boolean;
  namespaceName: string | null;
}

export type CallForm = 'free' | 'member' | 'constructor';

export interface ExtractedCall {
  calledName: string;
  callForm: CallForm;
  receiverName: string | null;
  receiverType: string | null;
  line: number;
  argCount: number;
}

export interface ExtractionResult {
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
  calls: ExtractedCall[];
  typeEnv: Map<string, string>;
}

// ── Analysis types ─────────────────────────────────────────────────────────

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface ImpactResult {
  symbolId: string;
  symbolName: string;
  direction: 'upstream' | 'downstream';
  risk: RiskLevel;
  totalCount: number;
  directCount: number;
  byDepth: Record<number, SymbolInfo[]>;
}

export interface ChangedSymbol {
  id: string;
  name: string;
  kind: SymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  overlapStart: number;
  overlapEnd: number;
}

export interface SymbolConflict {
  symbolId: string;
  symbolName: string;
  symbolKind: SymbolKind;
  line: number;
  editedBy: Array<{ prNumber: number; author: string; status: string | null; isDraft: boolean }>;
  upstreamCallers: number;
  topCallers: Array<{ name: string; filePath: string; kind: string }>;
  risk: RiskLevel;
}

// ── Index result ───────────────────────────────────────────────────────────

export interface IndexResult {
  filesIndexed: number;
  filesSkipped: number;
  filesDeleted: number;
  symbolCount: number;
  refCount: number;
  importCount: number;
  durationMs: number;
}

// ── Scanned file ───────────────────────────────────────────────────────────

export interface ScannedFile {
  filePath: string;
  relativePath: string;
  size: number;
}
