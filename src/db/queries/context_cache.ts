import type Database from 'better-sqlite3';
import type { ContextCache, ContextTier } from '../../types.js';

export function getContextCache(
  db: Database.Database,
  repo: string,
  tier: ContextTier
): ContextCache | null {
  const row = db.prepare(
    'SELECT * FROM context_cache WHERE repo = ? AND tier = ?'
  ).get(repo, tier) as ContextCache | undefined;
  return row ?? null;
}

export function setContextCache(db: Database.Database, cache: ContextCache): void {
  db.prepare(`
    INSERT OR REPLACE INTO context_cache (repo, tier, content, team_state_hash, generated_at, token_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(cache.repo, cache.tier, cache.content, cache.team_state_hash, cache.generated_at, cache.token_count);
}

export function invalidateContextCache(db: Database.Database, repo: string): void {
  db.prepare('DELETE FROM context_cache WHERE repo = ?').run(repo);
}

export function getTeamStateHash(db: Database.Database, repo: string): string | null {
  const row = db.prepare('SELECT state_hash FROM team_state WHERE repo = ?').get(repo) as
    | { state_hash: string }
    | undefined;
  return row?.state_hash ?? null;
}

export function setTeamStateHash(db: Database.Database, repo: string, hash: string): void {
  db.prepare(`
    INSERT OR REPLACE INTO team_state (repo, state_hash, updated_at)
    VALUES (?, ?, ?)
  `).run(repo, hash, Math.floor(Date.now() / 1000));
}
