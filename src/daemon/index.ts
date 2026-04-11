import { createServer, type Server } from 'node:net';
import { existsSync, writeFileSync, unlinkSync, readFileSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDb, closeDb } from '../db/index.js';
import { getContextCache } from '../db/queries/context_cache.js';
import { getOpenConflicts } from '../db/queries/conflicts.js';
import { getRateLimit } from '../db/queries/rate_limit.js';
import { getFileOwners, getMergedPrsSince, pruneFileHistory } from '../db/queries/file_history.js';
import { getCheckpoint, updateCheckpoint } from '../db/queries/catchup.js';
import { getPendingDecisions } from '../db/queries/harvested_decisions.js';
import { computeAtlasGraph } from '../db/queries/atlas.js';
import type { ConflictAlert, FileTouchEntry, ContextTier } from '../types.js';

const DEVSYNC_DIR = join(homedir(), '.devsync');
const LOCK_FILE = join(DEVSYNC_DIR, 'server.lock');
const SOCKET_PATH = join(DEVSYNC_DIR, 'server.sock');
const VERSION = '0.1.0';

// -- State --
let startedAt = Date.now();
let lastSyncAt: number | null = null;
let syncComplete = false;
let syncIntervalHandle: ReturnType<typeof setInterval> | null = null;
let server: Server | null = null;
let consecutiveFailures = 0;
let currentIntervalMs = 30 * 1000; // 30 seconds — 304s are free, no rate limit cost
let currentRepo: string | null = null;
let fileWatcher: FSWatcher | null = null;
let reindexTimer: ReturnType<typeof setTimeout> | null = null;
let reindexing = false;

// Lazy imports (avoids circular deps at module load time)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _syncRepo: ((repo: string) => Promise<any>) | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _runConflicts: ((repo: string) => Promise<any>) | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _buildContext: ((repo: string) => Promise<any>) | null = null;

async function loadModules() {
  const { syncRepo } = await import('./sync-loop.js');
  const { runConflictDetection } = await import('./conflict-runner.js');
  const { buildContext } = await import('./context-builder.js');
  _syncRepo = syncRepo;
  _runConflicts = runConflictDetection;
  _buildContext = buildContext;
}

// -- PID lock --
function acquireLock(): void {
  mkdirSync(DEVSYNC_DIR, { recursive: true });
  if (existsSync(LOCK_FILE)) {
    const pid = parseInt(readFileSync(LOCK_FILE, 'utf-8').trim());
    if (!isNaN(pid)) {
      try {
        process.kill(pid, 0); // 0 = just check existence
        console.error(`DevSync daemon already running (PID ${pid}). Exiting.`);
        process.exit(1);
      } catch {
        // PID doesn't exist — stale lock, continue
        console.log(`Stale lock file found (PID ${pid}), removing.`);
      }
    }
  }
  writeFileSync(LOCK_FILE, String(process.pid), 'utf-8');
}

function releaseLock(): void {
  try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
  try { unlinkSync(SOCKET_PATH); } catch { /* ignore */ }
}

// -- Full sync cycle --
async function runFullSync(repo: string): Promise<void> {
  try {
    const syncResult = _syncRepo ? await _syncRepo(repo) : null;
    if (_runConflicts) await _runConflicts(repo);
    if (_buildContext) await _buildContext(repo);
    lastSyncAt = Date.now();
    syncComplete = true;
    consecutiveFailures = 0;

    // Publish presence heartbeat (non-blocking, non-fatal)
    try {
      const configPath = join(process.cwd(), '.devsync', 'config.json');
      if (existsSync(configPath)) {
        const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { presence_gist_id?: string };
        if (config.presence_gist_id) {
          const { publishPresence } = await import('../presence/heartbeat.js');
          publishPresence(config.presence_gist_id).catch(() => {});
        }
      }
    } catch { /* presence is optional */ }

    // Adapt poll interval based on repo activity
    if (syncResult?.pollIntervalMs && syncResult.pollIntervalMs !== currentIntervalMs) {
      const oldMs = currentIntervalMs;
      currentIntervalMs = syncResult.pollIntervalMs;
      if (currentRepo) startSyncInterval(currentRepo, currentIntervalMs);
      console.log(`[${new Date().toISOString()}] Poll interval: ${oldMs / 1000}s → ${currentIntervalMs / 1000}s`);
    }

    console.log(`[${new Date().toISOString()}] Sync complete for ${repo}`);
  } catch (err) {
    consecutiveFailures++;
    // Circuit breaker: exponential backoff on consecutive failures, cap at 30 minutes
    const backoffMs = Math.min(currentIntervalMs * Math.pow(2, consecutiveFailures - 1), 30 * 60 * 1000);
    if (backoffMs !== currentIntervalMs && currentRepo) {
      startSyncInterval(currentRepo, backoffMs);
      console.error(`[${new Date().toISOString()}] Sync failed (${consecutiveFailures}x). Backing off to ${backoffMs / 1000}s`);
    } else {
      console.error(`Sync error for ${repo}:`, err instanceof Error ? err.message : err);
    }
  }
}

// -- Message handler --
interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

interface RpcResponse {
  id: string;
  result?: unknown;
  error?: string;
}

async function handleMessage(req: RpcRequest): Promise<RpcResponse> {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);

  try {
    switch (req.method) {
      case 'ping': {
        return {
          id: req.id,
          result: {
            pong: true,
            uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
            version: VERSION,
          },
        };
      }

      case 'get_context': {
        const repo = req.params?.repo as string;
        const tier = (req.params?.tier as ContextTier) ?? 'standard';
        if (!repo) return { id: req.id, error: 'repo is required' };

        const cached = getContextCache(db, repo, tier);
        if (!cached) {
          return {
            id: req.id,
            result: {
              content: syncComplete
                ? 'No context available yet. Try again shortly.'
                : 'DevSync is still syncing. Context will be available soon.',
              generated_at: now,
              data_age_seconds: 0,
              sync_complete: syncComplete,
            },
          };
        }

        return {
          id: req.id,
          result: {
            content: cached.content,
            generated_at: cached.generated_at,
            data_age_seconds: now - cached.generated_at,
            sync_complete: syncComplete,
          },
        };
      }

      case 'get_conflicts': {
        const repo = req.params?.repo as string;
        if (!repo) return { id: req.id, error: 'repo is required' };

        const conflicts = getOpenConflicts(db, repo);
        return {
          id: req.id,
          result: {
            conflicts,
            data_age_seconds: lastSyncAt ? now - Math.floor(lastSyncAt / 1000) : null,
            sync_complete: syncComplete,
          },
        };
      }

      case 'who_is_on': {
        const repo = req.params?.repo as string;
        const file = req.params?.file as string;
        if (!repo || !file) return { id: req.id, error: 'repo and file are required' };

        const rows = db
          .prepare(
            `SELECT f.*, p.title as pr_title, p.state as pr_state
             FROM file_touch_index f
             JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
             WHERE f.repo = ? AND f.file_path = ? AND p.state = 'open' AND p.is_stale = 0
             ORDER BY f.updated_at DESC`,
          )
          .all(repo, file) as Array<FileTouchEntry & { pr_title: string; pr_state: string }>;

        return { id: req.id, result: { entries: rows, file } };
      }

      case 'get_status': {
        const rateLimitState = getRateLimit(db, 'graphql');
        const tokenPath = join(DEVSYNC_DIR, '.env');
        let hasToken = false;
        try { hasToken = existsSync(tokenPath) && readFileSync(tokenPath, 'utf-8').includes('GITHUB_TOKEN'); } catch {}
        return {
          id: req.id,
          result: {
            sync_complete: syncComplete,
            last_sync_at: lastSyncAt ? Math.floor(lastSyncAt / 1000) : null,
            data_age_seconds: lastSyncAt ? Math.floor((Date.now() - lastSyncAt) / 1000) : null,
            rate_limit: rateLimitState,
            uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
            poll_interval_seconds: Math.floor(currentIntervalMs / 1000),
            consecutive_failures: consecutiveFailures,
            db_path: join(DEVSYNC_DIR, 'cache.db'),
            version: VERSION,
            has_github_token: hasToken,
          },
        };
      }

      case 'trigger_sync': {
        const repo = req.params?.repo as string;
        if (!repo) return { id: req.id, error: 'repo is required' };
        // Fire-and-forget
        runFullSync(repo).catch((e) => console.error('trigger_sync error:', e));
        return { id: req.id, result: { ok: true, message: 'Sync triggered' } };
      }

      case 'get_prs': {
        const repo = req.params?.repo as string;
        if (!repo) return { id: req.id, error: 'repo is required' };
        const prs = db
          .prepare(
            `SELECT pr_number, author_login, title, head_branch, base_branch, state,
                    last_commit_at, activity_score, is_stale, updated_at
             FROM pull_requests
             WHERE repo = ? AND state = 'open'
             ORDER BY is_stale ASC, last_commit_at DESC`,
          )
          .all(repo);
        return {
          id: req.id,
          result: {
            prs,
            data_age_seconds: lastSyncAt ? now - Math.floor(lastSyncAt / 1000) : null,
          },
        };
      }

      case 'get_hotmap': {
        const repo = req.params?.repo as string;
        if (!repo) return { id: req.id, error: 'repo is required' };

        // Get all touched files for open PRs
        const rows = db
          .prepare(
            `SELECT f.file_path, f.pr_number, f.author_login
             FROM file_touch_index f
             JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
             WHERE f.repo = ? AND p.state = 'open'`,
          )
          .all(repo) as Array<{ file_path: string; pr_number: number; author_login: string }>;

        // Group by directory (first 2 path segments, e.g. "src/auth")
        const dirMap = new Map<string, Set<number>>();
        for (const row of rows) {
          const parts = row.file_path.split('/');
          const dir = parts.length >= 2 ? parts.slice(0, 2).join('/') : parts[0] ?? row.file_path;
          if (!dirMap.has(dir)) dirMap.set(dir, new Set());
          dirMap.get(dir)!.add(row.pr_number);
        }

        // Get conflict info per directory
        const conflicts = db
          .prepare(`SELECT shared_files, severity FROM conflict_alerts WHERE repo = ? AND acknowledged_at IS NULL`)
          .all(repo) as Array<{ shared_files: string; severity: string }>;

        const dirConflictSeverity = new Map<string, string>();
        const severityOrder: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
        for (const c of conflicts) {
          try {
            const files = JSON.parse(c.shared_files) as string[];
            for (const f of files) {
              const parts = f.split('/');
              const dir = parts.length >= 2 ? parts.slice(0, 2).join('/') : parts[0] ?? f;
              const existing = dirConflictSeverity.get(dir);
              if (!existing || severityOrder[c.severity]! < severityOrder[existing]!) {
                dirConflictSeverity.set(dir, c.severity);
              }
            }
          } catch { /* skip */ }
        }

        const hotmap = Array.from(dirMap.entries())
          .map(([dir, prs]) => ({
            dir,
            pr_count: prs.size,
            conflict_severity: dirConflictSeverity.get(dir) ?? null,
          }))
          .sort((a, b) => b.pr_count - a.pr_count)
          .slice(0, 7);

        return { id: req.id, result: { hotmap } };
      }

      case 'get_team_presence': {
        try {
          const configPath = join(process.cwd(), '.devsync', 'config.json');
          if (!existsSync(configPath)) return { id: req.id, result: { members: [] } };
          const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { presence_gist_id?: string };
          if (!config.presence_gist_id) return { id: req.id, result: { members: [], setup_needed: true } };
          const { readTeamPresence } = await import('../presence/heartbeat.js');
          const members = await readTeamPresence(config.presence_gist_id);
          return { id: req.id, result: { members } };
        } catch (err) {
          return { id: req.id, result: { members: [], error: (err as Error).message } };
        }
      }

      case 'get_team_commits': {
        const repo = req.params?.repo as string;
        const days = (req.params?.days as number) ?? 30;
        if (!repo) return { id: req.id, error: 'repo is required' };

        const since = Math.floor(Date.now() / 1000) - days * 86400;
        const commits = db.prepare(`
          SELECT sha, short_sha, author_login, author_name, message, committed_at, branch
          FROM repo_commits
          WHERE repo = ? AND committed_at > ?
          ORDER BY committed_at DESC
          LIMIT 100
        `).all(repo, since);

        return { id: req.id, result: { commits } };
      }

      case 'who_is_on_paths': {
        const repo = req.params?.repo as string;
        const paths = req.params?.paths as string[];
        if (!repo || !paths?.length) return { id: req.id, error: 'repo and paths are required' };

        const placeholders = paths.map(() => '?').join(', ');
        const rows = db
          .prepare(
            `SELECT f.file_path, f.branch, f.pr_number, f.author_login, f.additions, f.deletions,
                    f.updated_at, p.title as pr_title, p.is_stale, p.activity_score
             FROM file_touch_index f
             JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
             WHERE f.repo = ? AND f.file_path IN (${placeholders}) AND p.state = 'open'
             ORDER BY p.is_stale ASC, f.updated_at DESC`,
          )
          .all(repo, ...paths);

        return {
          id: req.id,
          result: {
            entries: rows,
            data_age_seconds: lastSyncAt ? now - Math.floor(lastSyncAt / 1000) : null,
          },
        };
      }

      case 'get_blast_radius': {
        const repo = req.params?.repo as string;
        const prNumber = req.params?.pr_number as number;
        if (!repo || !prNumber) return { id: req.id, error: 'repo and pr_number are required' };

        const pr = db.prepare(`SELECT * FROM pull_requests WHERE repo = ? AND pr_number = ?`).get(repo, prNumber);
        const files = db.prepare(
          `SELECT file_path, additions, deletions FROM file_touch_index WHERE repo = ? AND pr_number = ?`,
        ).all(repo, prNumber) as Array<{ file_path: string; additions: number; deletions: number }>;

        if (files.length === 0) {
          return { id: req.id, result: { pr, files: [], overlapping_prs: [], conflicts: [] } };
        }

        const filePaths = files.map((f) => f.file_path);
        const ph = filePaths.map(() => '?').join(', ');
        const overlapping = db.prepare(
          `SELECT f.pr_number, f.author_login, f.file_path, p.head_branch, p.title, p.is_stale
           FROM file_touch_index f
           JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
           WHERE f.repo = ? AND f.file_path IN (${ph}) AND f.pr_number != ? AND p.state = 'open'
           ORDER BY p.is_stale ASC, f.pr_number`,
        ).all(repo, ...filePaths, prNumber);

        const conflicts = db.prepare(
          `SELECT * FROM conflict_alerts WHERE repo = ? AND (pr_number_a = ? OR pr_number_b = ?) AND acknowledged_at IS NULL`,
        ).all(repo, prNumber, prNumber);

        return { id: req.id, result: { pr, files, overlapping_prs: overlapping, conflicts } };
      }

      case 'get_catchup': {
        const repo = req.params?.repo as string;
        const since = req.params?.since as number | undefined;
        if (!repo) return { id: req.id, error: 'repo is required' };

        const checkpoint = getCheckpoint(db, repo);
        const sinceTs = since ?? checkpoint?.last_seen_merged_at ?? (now - 7 * 86400);

        const mergedPrs = getMergedPrsSince(db, repo, sinceTs);

        if (mergedPrs.length > 0) {
          updateCheckpoint(db, repo, mergedPrs[0].merged_at);
        } else {
          updateCheckpoint(db, repo);
        }

        return { id: req.id, result: { merged_prs: mergedPrs, since: sinceTs, checkpoint } };
      }

      case 'get_my_context': {
        const repo = req.params?.repo as string;
        const branch = req.params?.branch as string | undefined;
        if (!repo) return { id: req.id, error: 'repo is required' };

        const myFiles = branch
          ? (db.prepare(
              `SELECT f.file_path, f.additions, f.deletions
               FROM file_touch_index f
               JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
               WHERE f.repo = ? AND p.head_branch = ?`,
            ).all(repo, branch) as Array<{ file_path: string; additions: number; deletions: number }>)
          : [];

        const myPr = branch
          ? db.prepare(`SELECT * FROM pull_requests WHERE repo = ? AND head_branch = ? AND state = 'open'`).get(repo, branch)
          : null;

        const conflicts = branch
          ? db.prepare(
              `SELECT * FROM conflict_alerts WHERE repo = ? AND (branch_a = ? OR branch_b = ?) AND acknowledged_at IS NULL`,
            ).all(repo, branch, branch)
          : [];

        // Historical owners for files I'm touching
        const fileOwners: Record<string, Array<{ author_login: string; pr_count: number; total_lines: number; last_touched: number }>> = {};
        for (const f of myFiles.slice(0, 10)) {
          const owners = getFileOwners(db, repo, f.file_path);
          if (owners.length > 0) fileOwners[f.file_path] = owners;
        }

        return {
          id: req.id,
          result: {
            branch,
            my_pr: myPr,
            my_files: myFiles,
            conflicts,
            file_owners: fileOwners,
            sync_complete: syncComplete,
            data_age_seconds: lastSyncAt ? now - Math.floor(lastSyncAt / 1000) : null,
          },
        };
      }

      case 'get_file_owners': {
        const repo = req.params?.repo as string;
        const filePath = req.params?.file_path as string;
        if (!repo || !filePath) return { id: req.id, error: 'repo and file_path are required' };

        const owners = getFileOwners(db, repo, filePath);
        return { id: req.id, result: { owners, file_path: filePath } };
      }

      case 'get_harvested_decisions': {
        const repo = req.params?.repo as string;
        if (!repo) return { id: req.id, error: 'repo is required' };

        const decisions = getPendingDecisions(db, repo);
        return { id: req.id, result: { decisions } };
      }

      case 'get_atlas_graph': {
        const repo = req.params?.repo as string;
        if (!repo) return { id: req.id, error: 'repo is required' };
        const focus = req.params?.focus as string | undefined;
        const depth = req.params?.depth as number | undefined;

        const graph = computeAtlasGraph(db, repo, focus, depth);
        return { id: req.id, result: graph };
      }

      default:
        return { id: req.id, error: `Unknown method: ${req.method}` };
    }
  } catch (err) {
    return {
      id: req.id,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// -- Unix socket server --
function startSocketServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    // Remove stale socket file
    try { unlinkSync(SOCKET_PATH); } catch { /* ignore */ }

    server = createServer((socket) => {
      let buffer = '';

      socket.on('data', async (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? ''; // keep incomplete line in buffer

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let req: RpcRequest;
          try {
            req = JSON.parse(trimmed) as RpcRequest;
          } catch {
            socket.write(JSON.stringify({ id: 'unknown', error: 'Invalid JSON' }) + '\n');
            continue;
          }

          const response = await handleMessage(req);
          socket.write(JSON.stringify(response) + '\n');
        }
      });

      socket.on('error', (err) => {
        // Client disconnected abruptly — not an error we need to handle
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
          console.error('Socket client error:', err.message);
        }
      });
    });

    server.on('error', reject);
    server.listen(SOCKET_PATH, () => {
      console.log(`DevSync daemon listening on ${SOCKET_PATH}`);
      resolve();
    });
  });
}

// -- Config helpers --
function getRepoFromConfig(): string | null {
  try {
    const configPath = join(process.cwd(), '.devsync', 'config.json');
    if (!existsSync(configPath)) return null;
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { repo: string };
    return config.repo;
  } catch {
    return null;
  }
}

function startSyncInterval(repo: string, intervalMs: number): void {
  if (syncIntervalHandle) clearInterval(syncIntervalHandle);
  syncIntervalHandle = setInterval(() => {
    runFullSync(repo).catch((e) => console.error('Interval sync error:', e));
  }, intervalMs);
}

// -- File watcher for instant code intel reindex --
function startFileWatcher(repoPath: string, repo: string): void {
  if (fileWatcher) { fileWatcher.close(); fileWatcher = null; }

  const SKIP = new Set(['node_modules', 'dist', '.git', 'GitNexus', '.devsync', 'coverage', '__pycache__', '.next']);
  const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.rb', '.php', '.vue']);

  function triggerReindex() {
    if (reindexTimer) clearTimeout(reindexTimer);
    reindexTimer = setTimeout(async () => {
      if (reindexing) return;
      reindexing = true;
      try {
        const { fullIndex } = await import('../code-intel/index.js');
        const db = getDb();
        const t0 = Date.now();
        const result = await fullIndex(db, repo, repoPath);
        console.log(`[reindex] ${result.symbolCount} symbols, ${result.refCount} edges (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      } catch (err) {
        console.error('[reindex] Error:', err instanceof Error ? err.message : err);
      } finally {
        reindexing = false;
      }
    }, 1500); // debounce 1.5s
  }

  try {
    fileWatcher = watch(repoPath, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const parts = filename.toString().split('/');
      if (parts.some(p => SKIP.has(p))) return;
      const ext = '.' + filename.toString().split('.').pop();
      if (!CODE_EXTS.has(ext)) return;
      triggerReindex();
    });
    console.log('[watcher] Watching for file changes...');
  } catch {
    console.warn('[watcher] Could not start file watcher — reindex manually');
  }
}

// -- Graceful shutdown --
function shutdown(signal: string): void {
  console.log(`\nReceived ${signal}. Shutting down...`);
  if (syncIntervalHandle) clearInterval(syncIntervalHandle);
  if (fileWatcher) { fileWatcher.close(); fileWatcher = null; }
  if (reindexTimer) clearTimeout(reindexTimer);
  if (server) server.close();
  releaseLock();
  closeDb();
  process.exit(0);
}

// -- Main entry --
export async function startDaemon(): Promise<void> {
  acquireLock();
  console.log(`DevSync daemon starting (PID ${process.pid})...`);

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
    shutdown('uncaughtException');
  });

  await loadModules();

  // Prune old file history on startup
  try { pruneFileHistory(getDb()); } catch { /* non-fatal */ }

  await startSocketServer();

  const repo = getRepoFromConfig();
  if (!repo) {
    console.warn('No .devsync/config.json found. Run `devsync init` first.');
    console.log('Daemon running but idle — waiting for config.');
    return;
  }

  currentRepo = repo;
  console.log(`Syncing repo: ${repo}`);

  // Initial sync (blocking — populates cache before declaring ready)
  await runFullSync(repo);

  // Start adaptive polling — interval adjusts on each sync based on repo activity
  startSyncInterval(repo, currentIntervalMs);

  // Watch local files for instant code intel reindex
  startFileWatcher(process.cwd(), repo);

  console.log(`Daemon ready. Polling every ${currentIntervalMs / 1000}s.`);
}

// Allow running directly: node src/daemon/index.js
if (process.argv[1] && process.argv[1].endsWith('daemon/index.js')) {
  startDaemon().catch((err) => {
    console.error('Failed to start daemon:', err);
    process.exit(1);
  });
}
