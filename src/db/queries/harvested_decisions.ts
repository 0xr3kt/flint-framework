import type Database from 'better-sqlite3';
import { nanoid } from 'nanoid';

export interface HarvestedDecision {
  id: string;
  repo: string;
  pr_number: number;
  title: string;
  body: string;
  detected_at: number;
  accepted: number; // 0=pending, 1=accepted, -1=dismissed
}

export function upsertHarvestedDecision(db: Database.Database, repo: string, prNumber: number, title: string, body: string): void {
  const existing = db.prepare(
    'SELECT id FROM harvested_decisions WHERE repo = ? AND pr_number = ? AND title = ?'
  ).get(repo, prNumber, title);
  if (existing) return;
  db.prepare(`
    INSERT OR IGNORE INTO harvested_decisions (id, repo, pr_number, title, body, detected_at, accepted)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `).run(nanoid(8), repo, prNumber, title, body, Math.floor(Date.now() / 1000));
}

export function getPendingDecisions(db: Database.Database, repo: string): HarvestedDecision[] {
  return db.prepare(
    'SELECT * FROM harvested_decisions WHERE repo = ? AND accepted = 0 ORDER BY detected_at DESC LIMIT 20'
  ).all(repo) as HarvestedDecision[];
}

export function getAcceptedDecisions(db: Database.Database, repo: string): HarvestedDecision[] {
  return db.prepare(
    'SELECT * FROM harvested_decisions WHERE repo = ? AND accepted = 1 ORDER BY detected_at DESC LIMIT 50'
  ).all(repo) as HarvestedDecision[];
}

export function acceptDecision(db: Database.Database, id: string): void {
  db.prepare('UPDATE harvested_decisions SET accepted = 1 WHERE id = ?').run(id);
}

export function dismissDecision(db: Database.Database, id: string): void {
  db.prepare('UPDATE harvested_decisions SET accepted = -1 WHERE id = ?').run(id);
}
