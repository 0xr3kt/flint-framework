import type Database from 'better-sqlite3';
import type { RateLimitState } from '../../types.js';

export function getRateLimit(db: Database.Database, resource: string): RateLimitState | null {
  const row = db.prepare(
    'SELECT resource, remaining, reset_at, updated_at FROM rate_limit WHERE resource = ?'
  ).get(resource) as RateLimitState | undefined;
  return row ?? null;
}

export function upsertRateLimit(db: Database.Database, state: RateLimitState): void {
  db.prepare(
    'INSERT OR REPLACE INTO rate_limit (resource, remaining, reset_at, updated_at) VALUES (?, ?, ?, ?)'
  ).run(state.resource, state.remaining, state.reset_at, state.updated_at);
}

export function isRateLimited(db: Database.Database, resource: string): boolean {
  const state = getRateLimit(db, resource);
  if (!state) return false;
  const now = Math.floor(Date.now() / 1000);
  // If reset time has passed, not limited regardless of remaining
  if (state.reset_at <= now) return false;
  return state.remaining < 50;
}
