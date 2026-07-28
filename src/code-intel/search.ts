/**
 * Hybrid search engine — BM25 (FTS5) + Semantic + Reciprocal Rank Fusion.
 *
 * Indexed retrieval with optional semantic fusion:
 *   1. BM25 via SQLite FTS5 (keyword matching)
 *   2. Semantic via embedding cosine similarity (conceptual matching)
 *   3. LIKE fallback only when FTS is unavailable or returns no matches
 *
 * Combined using Reciprocal Rank Fusion (RRF) with K=60.
 */
import type Database from 'better-sqlite3';
import { isEmbeddingReady, semanticSearch } from './embeddings.js';

export interface HybridSearchResult {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  is_exported: number;
  score: number;
  rank: number;
  source: 'bm25' | 'like' | 'hybrid';
  caller_count: number;
}

const RRF_K = 60;
const MAX_CANDIDATES = 900;
const MIN_CANDIDATES = 500;
const RETRIEVAL_STOP_WORDS = new Set([
  'backend',
  'code',
  'dependency',
  'flow',
  'frontend',
  'implementation',
  'logic',
  'mechanism',
  'process',
  'system',
]);

type SymbolData = Omit<HybridSearchResult, 'score' | 'rank' | 'source'>;

function normalizeSearchToken(token: string): string {
  const normalized = token.toLowerCase();
  if (normalized.length > 4 && normalized.endsWith('s')) return normalized.slice(0, -1);
  return normalized;
}

function hasStrongPrefixSimilarity(left: string, right: string): boolean {
  if (left.length < 4 || right.length < 4) return false;

  const maxComparable = Math.min(left.length, right.length);
  let commonPrefix = 0;
  while (
    commonPrefix < maxComparable &&
    left[commonPrefix] === right[commonPrefix]
  ) {
    commonPrefix++;
  }

  return commonPrefix >= 4 && commonPrefix / maxComparable >= 0.72;
}

function tokenizeForRanking(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .map(normalizeSearchToken)
    .filter(Boolean);
}

function lexicalBoost(queryTerms: Set<string>, symbol: SymbolData): number {
  const nameTerms = new Set(tokenizeForRanking(symbol.name));
  const pathTerms = new Set(tokenizeForRanking(symbol.file_path));
  let boost = 0;
  let matchedNameTerms = 0;

  for (const term of queryTerms) {
    if (nameTerms.has(term)) {
      boost += 0.024;
      matchedNameTerms++;
    } else if (
      [...nameTerms].some((nameTerm) => hasStrongPrefixSimilarity(nameTerm, term))
    ) {
      boost += 0.014;
      matchedNameTerms++;
    }

    if (pathTerms.has(term)) boost += 0.004;
  }

  const path = symbol.file_path.toLowerCase();
  const asksForTests = queryTerms.has('test') || queryTerms.has('spec') || queryTerms.has('fixture');
  const asksForLegacy = queryTerms.has('legacy');
  const asksForSdk = queryTerms.has('sdk') || queryTerms.has('client');
  const asksForErrors = queryTerms.has('error') || queryTerms.has('exception');
  const isMultiTermQuery = queryTerms.size > 1;

  if (nameTerms.size > 0) {
    boost += (matchedNameTerms / nameTerms.size) * 0.04;
  }

  if (
    !asksForTests &&
    (/(^|\/)(__tests__|tests?|specs?|fixtures?|mocks?)(\/|$)/.test(path) ||
      /\.(test|spec)\.[^/]+$/.test(path))
  ) {
    boost -= 0.08;
  }
  if (!asksForLegacy && /(^|\/)legacy(\/|$)/.test(path)) boost -= 0.06;
  if (!asksForSdk && /(^|\/)sdk(\/|$)/.test(path)) boost -= 0.035;
  if (
    !asksForErrors &&
    (/(^|\/)exceptions?(\.[^/]+|\/|$)/.test(path) ||
      /(error|exception)$/i.test(symbol.name))
  ) {
    boost -= 0.035;
  }
  if (
    isMultiTermQuery &&
    (symbol.kind === 'function' ||
      symbol.kind === 'method' ||
      symbol.kind === 'route')
  ) {
    boost += 0.018;
  } else if (
    isMultiTermQuery &&
    (symbol.kind === 'variable' ||
      symbol.kind === 'property' ||
      symbol.kind === 'constant')
  ) {
    boost -= 0.018;
  }

  if (/(^|\/)(src|app)(\/|$)/.test(path)) boost += 0.006;
  boost += Math.min(Math.log2(symbol.caller_count + 1) * 0.002, 0.012);
  if (symbol.is_exported) boost += 0.002;

  return boost;
}

function fetchSymbolData(
  db: Database.Database,
  repo: string,
  ids: string[],
): Map<string, SymbolData> {
  if (ids.length === 0) return new Map();

  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, name, kind, file_path, start_line, end_line, is_exported
    FROM symbols
    WHERE repo = ? AND id IN (${placeholders})
  `).all(repo, ...ids) as Array<Omit<SymbolData, 'caller_count'>>;

  const callerCounts = new Map<string, number>();
  const counts = db.prepare(`
    SELECT target_id, COUNT(*) AS caller_count
    FROM symbol_refs
    WHERE repo = ? AND type = 'calls' AND target_id IN (${placeholders})
    GROUP BY target_id
  `).all(repo, ...ids) as Array<{ target_id: string; caller_count: number }>;

  for (const row of counts) callerCounts.set(row.target_id, row.caller_count);

  return new Map(rows.map((row) => [
    row.id,
    { ...row, caller_count: callerCounts.get(row.id) ?? 0 },
  ]));
}

/**
 * Initialize FTS5 virtual table for symbol search.
 * Call once at startup or after full reindex.
 */
export function initSearchIndex(db: Database.Database, repo: string): boolean {
  try {
    db.function(
      'devsync_search_tokens',
      { deterministic: true },
      (value: string | null) => tokenizeForRanking(value ?? '').join(' '),
    );

    const existingColumns = db.prepare(
      "SELECT name FROM pragma_table_info('symbols_fts')",
    ).all() as Array<{ name: string }>;
    const existingTable = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts'",
    ).get() as { sql: string } | undefined;
    if (
      existingColumns.length > 0 && (
        !existingColumns.some((column) => column.name === 'repo') ||
        /\bfile_path\s+UNINDEXED\b/i.test(existingTable?.sql ?? '') ||
        /tokenchars\s+_/i.test(existingTable?.sql ?? '')
      )
    ) {
      db.exec('DROP TABLE symbols_fts');
    }

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
        symbol_id UNINDEXED,
        repo UNINDEXED,
        name,
        content,
        kind UNINDEXED,
        file_path,
        tokenize = 'unicode61'
      )
    `);

    // Rebuild only this repository's partition so indexing another checkout
    // cannot erase or leak search results from existing repositories.
    db.prepare('DELETE FROM symbols_fts WHERE repo = ?').run(repo);
    db.prepare(`
      INSERT INTO symbols_fts (symbol_id, repo, name, content, kind, file_path)
      SELECT id, repo,
             devsync_search_tokens(name),
             COALESCE(content, ''),
             kind,
             devsync_search_tokens(file_path)
      FROM symbols
      WHERE repo = ? AND kind NOT IN ('file', 'folder')
    `).run(repo);

    return true;
  } catch {
    // FTS5 not available — fall back to LIKE
    return false;
  }
}

/**
 * Search symbols using BM25 full-text search with RRF fusion.
 */
export async function hybridSearch(
  db: Database.Database,
  repo: string,
  query: string,
  limit = 30,
): Promise<HybridSearchResult[]> {
  const terms = tokenizeForRanking(query);
  if (terms.length === 0) return [];
  const uniqueTerms = [...new Set(terms.map((term) => term.toLowerCase()))];
  const queryTerms = new Set(uniqueTerms.map(normalizeSearchToken));
  const retrievalTerms = uniqueTerms.filter(
    (term) => !RETRIEVAL_STOP_WORDS.has(normalizeSearchToken(term)),
  );
  const indexedTerms = retrievalTerms.length > 0 ? retrievalTerms : uniqueTerms;
  const candidateLimit = Math.min(
    Math.max(limit * 10, MIN_CANDIDATES),
    MAX_CANDIDATES,
  );

  // Try BM25 search via FTS5
  let bm25Results: Array<{ id: string; score: number }> = [];
  let ftsAvailable = false;

  try {
    // Conceptual queries should retrieve symbols matching any meaningful
    // token. Requiring every token made useful multi-word queries return zero.
    const ftsQuery = indexedTerms
      .map((term) => `"${term.replaceAll('"', '""')}"*`)
      .join(' OR ');
    bm25Results = db.prepare(`
      SELECT symbol_id as id,
             -bm25(symbols_fts, 0.0, 0.0, 8.0, 1.0, 0.0, 3.0) as score
      FROM symbols_fts
      WHERE symbols_fts MATCH ? AND repo = ?
      ORDER BY bm25(symbols_fts, 0.0, 0.0, 8.0, 1.0, 0.0, 3.0)
      LIMIT ?
    `).all(ftsQuery, repo, candidateLimit) as Array<{ id: string; score: number }>;
    ftsAvailable = true;
  } catch {
    // FTS5 table doesn't exist or query failed
  }

  // LIKE is a compatibility fallback, not another normal ranking pass. Running
  // it after successful FTS scanned every symbol body and repeatedly scanned
  // the call graph, blocking the MCP event loop for minutes on large repos.
  let likeResultIds: string[] = [];
  if (!ftsAvailable || bm25Results.length === 0) {
    const normalizedQuery = query.trim().toLowerCase();
    const tokenClauses = indexedTerms
      .map(() => `(LOWER(s.name) LIKE ? OR LOWER(COALESCE(s.content, '')) LIKE ? OR LOWER(s.file_path) LIKE ?)`)
      .join(' OR ');
    const likeParams = indexedTerms.flatMap((term) => {
      const pattern = `%${term.toLowerCase()}%`;
      return [pattern, pattern, pattern];
    });
    const likeResults = db.prepare(`
      SELECT s.id
      FROM symbols s
      WHERE s.repo = ? AND (${tokenClauses}) AND s.kind NOT IN ('file', 'folder')
      ORDER BY
        CASE
          WHEN LOWER(s.name) = ? THEN 0
          WHEN LOWER(s.name) LIKE ? THEN 1
          WHEN LOWER(s.name) LIKE ? THEN 2
          ELSE 3
        END,
        s.is_exported DESC,
        LENGTH(s.name)
      LIMIT ?
    `).all(
      repo,
      ...likeParams,
      normalizedQuery,
      `${normalizedQuery}%`,
      `%${normalizedQuery}%`,
      candidateLimit,
    ) as Array<{ id: string }>;
    likeResultIds = likeResults.map((row) => row.id);
  }

  // ── Reciprocal Rank Fusion ─────────────────────────────────��──────────

  const scores = new Map<string, number>();
  const resultSources = new Map<string, Set<'bm25' | 'like' | 'semantic'>>();

  // BM25 scores
  for (let i = 0; i < bm25Results.length; i++) {
    const id = bm25Results[i].id;
    scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
    resultSources.set(id, new Set(['bm25']));
  }

  // LIKE fallback scores
  for (let i = 0; i < likeResultIds.length; i++) {
    const id = likeResultIds[i];
    scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
    resultSources.set(id, new Set(['like']));
  }

  // Semantic search scores (if embedding model is ready)
  if (isEmbeddingReady()) {
    try {
      const semanticResults = await semanticSearch(db, repo, query, candidateLimit);
      for (let i = 0; i < semanticResults.length; i++) {
        const id = semanticResults[i].symbolId;
        scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
        const sources = resultSources.get(id) ?? new Set();
        sources.add('semantic');
        resultSources.set(id, sources);
      }
    } catch {
      // Semantic search failed — continue with BM25 + LIKE only
    }
  }

  // Fetch metadata and caller counts only for the bounded candidate set.
  const symbolData = fetchSymbolData(db, repo, [...scores.keys()]);
  for (const [id, data] of symbolData) {
    scores.set(id, (scores.get(id) ?? 0) + lexicalBoost(queryTerms, data));
  }

  // Sort by RRF score descending
  const sorted = [...scores.entries()]
    .filter(([id]) => symbolData.has(id))
    .sort(([, a], [, b]) => b - a)
    .slice(0, limit);

  return sorted.map(([id, score], i) => {
    const data = symbolData.get(id);
    return {
      id,
      name: data?.name ?? '?',
      kind: data?.kind ?? '?',
      file_path: data?.file_path ?? '?',
      start_line: data?.start_line ?? 0,
      end_line: data?.end_line ?? 0,
      is_exported: data?.is_exported ?? 0,
      caller_count: data?.caller_count ?? 0,
      score,
      rank: i + 1,
      source: (resultSources.get(id)?.size ?? 0) > 1
        ? 'hybrid' as const
        : resultSources.get(id)?.has('like')
          ? 'like' as const
          : 'bm25' as const,
    };
  });
}
