import { describe, it, expect, afterEach } from 'vitest';
import { openDatabase } from '../migrate.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('openDatabase — schema migration', () => {
  const tmpDirs: string[] = [];

  function freshDb() {
    const dir = mkdtempSync(join(tmpdir(), 'devsync-test-'));
    tmpDirs.push(dir);
    return openDatabase(join(dir, 'test.db'));
  }

  afterEach(() => {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true }); } catch { /* ignore */ }
    }
    tmpDirs.length = 0;
  });

  // Regression test for Bug #3: SQL comments before CREATE TABLE caused
  // the migration to skip those statements entirely.
  it('creates all tables including those preceded by SQL comments', () => {
    const db = freshDb();

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);

    // Core tables
    expect(names).toContain('pull_requests');
    expect(names).toContain('file_touch_index');
    expect(names).toContain('conflict_alerts');
    expect(names).toContain('context_cache');

    // Tables that were preceded by -- comments in schema.sql (Bug #3 regression)
    expect(names).toContain('file_history');
    expect(names).toContain('user_checkpoints');
    expect(names).toContain('harvested_decisions');

    db.close();
  });

  it('adds all migration columns on a fresh database', () => {
    const db = freshDb();

    const prCols = db.prepare('PRAGMA table_info(pull_requests)').all() as Array<{ name: string }>;
    const prColNames = prCols.map((c) => c.name);
    expect(prColNames).toContain('is_draft');
    expect(prColNames).toContain('review_decision');
    expect(prColNames).toContain('ci_status');
    expect(prColNames).toContain('approvals_count');

    const ftiCols = db.prepare('PRAGMA table_info(file_touch_index)').all() as Array<{ name: string }>;
    expect(ftiCols.map((c) => c.name)).toContain('line_ranges');

    const conflictCols = db.prepare('PRAGMA table_info(conflict_alerts)').all() as Array<{ name: string }>;
    expect(conflictCols.map((c) => c.name)).toContain('reasons');

    db.close();
  });

  it('is idempotent — running openDatabase twice does not error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'devsync-test-'));
    tmpDirs.push(dir);
    const dbPath = join(dir, 'test.db');

    const db1 = openDatabase(dbPath);
    db1.close();

    // Second run — should not throw (columns already exist)
    const db2 = openDatabase(dbPath);
    const tables = db2
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toContain('file_history');
    db2.close();
  });

  it('creates indexes for new tables', () => {
    const db = freshDb();

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
      .all() as Array<{ name: string }>;
    const indexNames = indexes.map((i) => i.name);

    expect(indexNames).toContain('idx_file_history');
    expect(indexNames).toContain('idx_harvested_decisions');

    db.close();
  });
});
