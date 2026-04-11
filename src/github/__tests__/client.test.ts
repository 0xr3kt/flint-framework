import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { RateLimiter } from '../rate-limiter.js';
import { openDatabase } from '../../db/migrate.js';
import { upsertFileTouches } from '../../db/queries/file_touch_index.js';
import { detectConflicts } from '../../db/queries/conflicts.js';
import { upsertPullRequest } from '../../db/queries/pull_requests.js';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Helper: create in-memory DB with schema
function createTestDb(): Database.Database {
  // Use temp file for testing since openDatabase reads schema.sql from __dirname
  const tmpDir = os.tmpdir();
  const dbPath = path.join(tmpDir, `devsync-test-${Date.now()}.db`);
  const db = openDatabase(dbPath);
  return db;
}

describe('RateLimiter', () => {
  let db: Database.Database;
  let limiter: RateLimiter;

  beforeEach(() => {
    db = createTestDb();
    limiter = new RateLimiter(db);
  });

  it('allows requests when circuit is closed', async () => {
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });

  it('opens circuit after maxFailures consecutive failures', async () => {
    limiter.onFailure();
    limiter.onFailure();
    limiter.onFailure(); // 3rd failure opens circuit

    expect(limiter.isCircuitOpen()).toBe(true);
    await expect(limiter.acquire()).rejects.toThrow('circuit breaker open');
  });

  it('opens circuit immediately on secondary rate limit', async () => {
    limiter.onFailure(true); // secondary rate limit
    expect(limiter.isCircuitOpen()).toBe(true);
  });

  it('resets failure count on success', () => {
    limiter.onFailure();
    limiter.onFailure();
    limiter.onSuccess(4000, Math.floor(Date.now() / 1000) + 3600);

    const status = limiter.getStatus();
    expect(status.consecutiveFailures).toBe(0);
    expect(status.circuitOpen).toBe(false);
  });

  it('enforces minimum interval between requests', async () => {
    const start = Date.now();
    await limiter.acquire();
    await limiter.acquire(); // second call should be delayed
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(180); // ~200ms with some tolerance
  });
});

describe('conflict detection SQL', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
  });

  it('detects overlapping files between two open PRs', () => {
    const now = Math.floor(Date.now() / 1000);
    const repo = 'owner/repo';

    // Insert two open PRs
    upsertPullRequest(db, {
      repo,
      pr_number: 1,
      author_login: 'alice',
      title: 'PR 1',
      head_branch: 'feature/auth',
      base_branch: 'main',
      head_repo: repo,
      state: 'open',
      last_commit_at: now,
      last_commit_sha: 'abc123',
      merge_base_sha: null,
      activity_score: 1.0,
      is_stale: 0,
      updated_at: now,
    });

    upsertPullRequest(db, {
      repo,
      pr_number: 2,
      author_login: 'bob',
      title: 'PR 2',
      head_branch: 'feature/api',
      base_branch: 'main',
      head_repo: repo,
      state: 'open',
      last_commit_at: now,
      last_commit_sha: 'def456',
      merge_base_sha: null,
      activity_score: 1.0,
      is_stale: 0,
      updated_at: now,
    });

    // Both PRs touch the same file
    upsertFileTouches(db, [
      {
        file_path: 'src/auth/middleware.ts',
        repo,
        branch: 'feature/auth',
        pr_number: 1,
        author_login: 'alice',
        additions: 30,
        deletions: 10,
        updated_at: now,
      },
      {
        file_path: 'src/auth/middleware.ts',
        repo,
        branch: 'feature/api',
        pr_number: 2,
        author_login: 'bob',
        additions: 15,
        deletions: 5,
        updated_at: now,
      },
    ]);

    const conflicts = detectConflicts(db, repo);

    expect(conflicts).toHaveLength(1);
    // branch_a/b ordering is lexicographic ("feature/api" < "feature/auth")
    // so bob (feature/api) becomes author_a, alice (feature/auth) becomes author_b
    const authors = [conflicts[0].author_a, conflicts[0].author_b];
    expect(authors).toContain('alice');
    expect(authors).toContain('bob');
    expect(conflicts[0].shared_files).toContain('src/auth/middleware.ts');
    expect(conflicts[0].severity).toBe('low'); // 1 file, no readiness signals → low with new scoring
  });

  it('returns no conflicts when PRs touch different files', () => {
    const now = Math.floor(Date.now() / 1000);
    const repo = 'owner/repo';

    upsertPullRequest(db, {
      repo, pr_number: 1, author_login: 'alice', title: 'PR 1',
      head_branch: 'feature/auth', base_branch: 'main', head_repo: repo,
      state: 'open', last_commit_at: now, last_commit_sha: 'abc', merge_base_sha: null,
      activity_score: 1.0, is_stale: 0, updated_at: now,
    });
    upsertPullRequest(db, {
      repo, pr_number: 2, author_login: 'bob', title: 'PR 2',
      head_branch: 'feature/api', base_branch: 'main', head_repo: repo,
      state: 'open', last_commit_at: now, last_commit_sha: 'def', merge_base_sha: null,
      activity_score: 1.0, is_stale: 0, updated_at: now,
    });

    upsertFileTouches(db, [
      { file_path: 'src/auth.ts', repo, branch: 'feature/auth', pr_number: 1, author_login: 'alice', additions: 10, deletions: 0, updated_at: now },
    ]);
    upsertFileTouches(db, [
      { file_path: 'src/api.ts', repo, branch: 'feature/api', pr_number: 2, author_login: 'bob', additions: 10, deletions: 0, updated_at: now },
    ]);

    const conflicts = detectConflicts(db, repo);
    expect(conflicts).toHaveLength(0);
  });

  it('classifies severity as critical for config file overlap', () => {
    const now = Math.floor(Date.now() / 1000);
    const repo = 'owner/repo';

    upsertPullRequest(db, {
      repo, pr_number: 1, author_login: 'alice', title: 'PR 1',
      head_branch: 'feat/a', base_branch: 'main', head_repo: repo,
      state: 'open', last_commit_at: now, last_commit_sha: 'a', merge_base_sha: null,
      activity_score: 1.0, is_stale: 0, updated_at: now,
    });
    upsertPullRequest(db, {
      repo, pr_number: 2, author_login: 'bob', title: 'PR 2',
      head_branch: 'feat/b', base_branch: 'main', head_repo: repo,
      state: 'open', last_commit_at: now, last_commit_sha: 'b', merge_base_sha: null,
      activity_score: 1.0, is_stale: 0, updated_at: now,
    });

    upsertFileTouches(db, [
      { file_path: 'schema.sql', repo, branch: 'feat/a', pr_number: 1, author_login: 'alice', additions: 5, deletions: 0, updated_at: now },
      { file_path: 'schema.sql', repo, branch: 'feat/b', pr_number: 2, author_login: 'bob', additions: 5, deletions: 0, updated_at: now },
    ]);

    const conflicts = detectConflicts(db, repo);
    expect(conflicts[0].severity).toBe('high'); // critical file pattern (+3) but no readiness boost → high
  });
});
