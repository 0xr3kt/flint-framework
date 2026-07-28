/**
 * Semantic embedding system — generates vector embeddings for symbols.
 *
 * Uses Hugging Face transformers.js with Snowflake/snowflake-arctic-embed-xs:
 *   - 22M parameters, 384 dimensions, ~90MB model
 *   - Runs locally via ONNX Runtime (CPU or GPU)
 *   - No external API calls needed
 *
 * Embeddings enable:
 *   - Semantic code search (find conceptually similar code)
 *   - RRF fusion with BM25 for hybrid search
 *   - Code similarity detection
 */
import type Database from 'better-sqlite3';

// Lazy-loaded pipeline
let embedder: any = null;
let modelReady = false;
let loading = false;

const MODEL_ID = 'Snowflake/snowflake-arctic-embed-xs';
const TRANSFORMERS_PACKAGE = '@huggingface/transformers';
const EMBEDDING_DIM = 384;
const BATCH_SIZE = 16;
const MAX_SNIPPET_LENGTH = 500;

interface EmbeddingRow {
  symbol_id: string;
  embedding: Buffer;
}

/**
 * Initialize the embedding model. Call once at startup.
 * Downloads model on first use (~90MB), then cached locally.
 */
export async function initEmbeddingModel(): Promise<boolean> {
  if (modelReady) return true;
  if (loading) return false;
  loading = true;

  try {
    const { pipeline } = await import(TRANSFORMERS_PACKAGE);
    embedder = await pipeline('feature-extraction', MODEL_ID, {
      dtype: 'fp32',
      device: 'cpu',
    });
    modelReady = true;
    loading = false;
    return true;
  } catch (err) {
    console.error('[embeddings] Failed to load model:', (err as Error).message);
    loading = false;
    return false;
  }
}

/**
 * Check if the embedding model is ready.
 */
export function isEmbeddingReady(): boolean {
  return modelReady;
}

/**
 * Generate embedding for a single text string.
 * Returns a Float32Array of EMBEDDING_DIM dimensions.
 */
async function embed(text: string): Promise<Float32Array> {
  if (!embedder) throw new Error('Embedding model not initialized');
  const output = await embedder(text, { pooling: 'cls', normalize: true });
  return output.data as Float32Array;
}

/**
 * Generate embeddings for a batch of texts.
 */
async function embedBatch(texts: string[]): Promise<Float32Array[]> {
  const results: Float32Array[] = [];
  for (const text of texts) {
    results.push(await embed(text));
  }
  return results;
}

/**
 * Format a symbol into embeddable text.
 */
function formatSymbolText(
  name: string,
  kind: string,
  filePath: string,
  content: string | null,
): string {
  const parts = [
    `${kind}: ${name}`,
    `file: ${filePath}`,
  ];
  if (content) {
    const snippet = content.length > MAX_SNIPPET_LENGTH
      ? content.slice(0, MAX_SNIPPET_LENGTH) + '...'
      : content;
    parts.push(snippet);
  }
  return parts.join('\n');
}

/**
 * Initialize the embeddings table in SQLite.
 */
export function initEmbeddingTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS symbol_embeddings (
      symbol_id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      embedding BLOB NOT NULL,
      indexed_at INTEGER NOT NULL
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_embeddings_repo ON symbol_embeddings(repo)
  `);
}

/**
 * Generate and store embeddings for all symbols in a repo.
 * Only processes symbols that don't already have embeddings.
 */
export async function generateEmbeddings(
  db: Database.Database,
  repo: string,
): Promise<{ generated: number; skipped: number; errors: number }> {
  if (!modelReady) {
    const ok = await initEmbeddingModel();
    if (!ok) return { generated: 0, skipped: 0, errors: 1 };
  }

  initEmbeddingTable(db);

  // Get symbols without embeddings
  const symbols = db.prepare(`
    SELECT s.id, s.name, s.kind, s.file_path, s.content
    FROM symbols s
    WHERE s.repo = ? AND s.kind IN ('function', 'method', 'class', 'interface')
      AND s.id NOT IN (SELECT symbol_id FROM symbol_embeddings WHERE repo = ?)
    ORDER BY s.file_path
  `).all(repo, repo) as Array<{
    id: string; name: string; kind: string; file_path: string; content: string | null;
  }>;

  const now = Math.floor(Date.now() / 1000);
  let generated = 0;
  let skipped = 0;
  let errors = 0;

  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO symbol_embeddings (symbol_id, repo, embedding, indexed_at)
    VALUES (?, ?, ?, ?)
  `);

  // Process in batches
  for (let i = 0; i < symbols.length; i += BATCH_SIZE) {
    const batch = symbols.slice(i, i + BATCH_SIZE);
    const texts = batch.map(s => formatSymbolText(s.name, s.kind, s.file_path, s.content));

    try {
      const embeddings = await embedBatch(texts);

      db.transaction(() => {
        for (let j = 0; j < batch.length; j++) {
          const sym = batch[j];
          const emb = embeddings[j];
          // Store as raw binary (Float32Array → Buffer)
          const buffer = Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength);
          insertStmt.run(sym.id, repo, buffer, now);
          generated++;
        }
      })();
    } catch (err) {
      errors += batch.length;
    }
  }

  skipped = symbols.length - generated - errors;
  return { generated, skipped, errors };
}

/**
 * Search for symbols semantically similar to a query.
 * Returns symbol IDs ranked by cosine similarity.
 */
export async function semanticSearch(
  db: Database.Database,
  repo: string,
  query: string,
  limit = 20,
): Promise<Array<{ symbolId: string; distance: number }>> {
  if (!modelReady) return [];

  initEmbeddingTable(db);

  // Embed query
  const queryEmb = await embed(query);

  // Load all embeddings (brute-force cosine similarity for <5000 symbols)
  const rows = db.prepare(`
    SELECT symbol_id, embedding FROM symbol_embeddings WHERE repo = ?
  `).all(repo) as EmbeddingRow[];

  if (rows.length === 0) return [];

  // Compute cosine similarity with each stored embedding
  const results: Array<{ symbolId: string; distance: number }> = [];

  for (const row of rows) {
    const storedEmb = new Float32Array(
      row.embedding.buffer,
      row.embedding.byteOffset,
      row.embedding.byteLength / 4,
    );

    // Cosine similarity (embeddings are already normalized, so dot product = cosine)
    let dotProduct = 0;
    for (let i = 0; i < EMBEDDING_DIM; i++) {
      dotProduct += queryEmb[i] * storedEmb[i];
    }

    results.push({ symbolId: row.symbol_id, distance: 1 - dotProduct }); // distance = 1 - similarity
  }

  // Sort by distance ascending (smaller = more similar)
  results.sort((a, b) => a.distance - b.distance);

  return results.slice(0, limit);
}

/**
 * Clear embeddings for a repo (for re-indexing).
 */
export function clearEmbeddings(db: Database.Database, repo: string): void {
  try {
    db.prepare('DELETE FROM symbol_embeddings WHERE repo = ?').run(repo);
  } catch {
    // Table may not exist yet
  }
}
