import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function openDatabase(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');

  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
  // Split on semicolons, strip comment-only lines, run each statement
  const statements = schema
    .split(';')
    .map(s => s.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n').trim())
    .filter(s => s.length > 0 && !s.toUpperCase().startsWith('PRAGMA'));

  for (const stmt of statements) {
    db.exec(stmt + ';');
  }

  // Idempotent column migrations — safe to run every startup
  const columnMigrations = [
    'ALTER TABLE file_touch_index ADD COLUMN line_ranges TEXT DEFAULT NULL',
    'ALTER TABLE pull_requests ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE pull_requests ADD COLUMN review_decision TEXT DEFAULT NULL',
    'ALTER TABLE pull_requests ADD COLUMN ci_status TEXT DEFAULT NULL',
    'ALTER TABLE pull_requests ADD COLUMN approvals_count INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE conflict_alerts ADD COLUMN reasons TEXT DEFAULT '[]'",
  ];
  for (const sql of columnMigrations) {
    try { db.exec(sql); } catch { /* column already exists — safe to ignore */ }
  }

  // These indexes duplicate left prefixes of existing indexes:
  //   symbol_refs UNIQUE(repo, source_id, target_id, type)
  //   idx_sym_lines(repo, file_path, start_line, end_line)
  // Removing them preserves lookup plans while reducing graph write cost.
  db.exec(`
    DROP INDEX IF EXISTS idx_refs_source;
    DROP INDEX IF EXISTS idx_sym_file;
  `);

  return db;
}
