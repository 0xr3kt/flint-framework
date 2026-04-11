import type Database from 'better-sqlite3';
import { openDatabase } from './migrate.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

export type { Database };

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (_db) return _db;

  const dir = join(homedir(), '.devsync');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'cache.db');

  _db = openDatabase(dbPath);
  return _db;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}
