import type { Express, Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendToDaemon } from '../../mcp/daemon-client.js';
import { getDb } from '../../db/index.js';
import { getPullRequests } from '../../db/queries/pull_requests.js';
import { getFileDetail } from '../../db/queries/file_detail.js';
import { acceptDecision, dismissDecision } from '../../db/queries/harvested_decisions.js';
import { getFileSymbols, getCallersOf, getCallerCount } from '../../code-intel/storage.js';
import { searchSymbols, getCallTree, getHotspots, getUnusedExports, getFileDependencies, getCodeIntelStats, getImpact, findSymbolByName } from '../../code-intel/queries.js';
import { hybridSearch } from '../../code-intel/search.js';
import { getStoredCommunities } from '../../code-intel/community.js';
import { detectProcesses } from '../../code-intel/processes.js';
import { detectFramework } from '../../code-intel/framework.js';
import { detectChangedSymbols } from '../../code-intel/change-detector.js';
import { generateEmbeddings, isEmbeddingReady, initEmbeddingModel } from '../../code-intel/embeddings.js';
import { previewRename, applyRename } from '../../code-intel/rename.js';
import { shapeCheck, apiImpact } from '../../code-intel/shape-check.js';
import { runGraphQuery, graphQuerySchema } from '../../code-intel/graph-query.js';
import { computeMRO } from '../../code-intel/mro.js';
import { buildTestCoverage, getCoverageStats, getTestImpact } from '../../code-intel/test-coverage.js';
import { resolveReExport } from '../../code-intel/reexport-chain.js';
import { resolveFieldChain } from '../../code-intel/field-chains.js';
import { parseGitLog, parseGitBranches, getRepoStats } from '../../git/local-activity.js';

function parseJsonArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

export function registerRoutes(app: Express, repo: string): void {
  // GET /api/status
  app.get('/api/status', async (_req: Request, res: Response) => {
    try {
      const result = await sendToDaemon('get_status', {});
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/conflicts?repo=owner/repo
  app.get('/api/conflicts', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const result = await sendToDaemon('get_conflicts', { repo: r });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/context?repo=&tier=standard
  app.get('/api/context', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const tier = (req.query.tier as string) || 'standard';
    try {
      const result = await sendToDaemon('get_context', { repo: r, tier });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/prs?repo=
  app.get('/api/prs', (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const db = getDb();
      const prs = getPullRequests(db, r, 'open');
      const fileRows = db.prepare(`
        SELECT pr_number, COUNT(*) as file_count, json_group_array(file_path) as files_json
        FROM file_touch_index
        WHERE repo = ?
        GROUP BY pr_number
      `).all(r) as Array<{ pr_number: number; file_count: number; files_json: string | null }>;

      const filesByPr = new Map(
        fileRows.map((row) => [
          row.pr_number,
          {
            file_count: row.file_count,
            files_touched: parseJsonArray(row.files_json),
          },
        ]),
      );

      res.json({
        prs: prs.map((pr) => ({
          ...pr,
          file_count: filesByPr.get(pr.pr_number)?.file_count ?? 0,
          files_touched: filesByPr.get(pr.pr_number)?.files_touched ?? [],
        })),
      });
    } catch (err) {
      res.status(500).json({ error: 'DB error', message: (err as Error).message });
    }
  });

  // GET /api/who?repo=&file=
  app.get('/api/who', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const file = req.query.file as string;
    if (!file) { res.status(400).json({ error: 'file is required' }); return; }
    try {
      const result = await sendToDaemon('who_is_on', { repo: r, file });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // POST /api/sync?repo=
  app.post('/api/sync', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const result = await sendToDaemon('trigger_sync', { repo: r });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/hotmap?repo=
  app.get('/api/hotmap', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const result = await sendToDaemon('get_hotmap', { repo: r });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/blast?repo=&pr_number=
  app.get('/api/blast', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const pr_number = parseInt(req.query.pr_number as string);
    try {
      const result = await sendToDaemon('get_blast_radius', { repo: r, pr_number });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/catchup?repo=&since=
  app.get('/api/catchup', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const since = req.query.since as string;
    try {
      const result = await sendToDaemon('get_catchup', { repo: r, since: since ? parseInt(since) : undefined });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/decisions?repo=
  app.get('/api/decisions', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const db = getDb();
      const decisions = db.prepare(`
        SELECT id, repo, pr_number, title, body, detected_at, accepted
        FROM harvested_decisions
        WHERE repo = ? AND accepted >= 0
        ORDER BY accepted ASC, detected_at DESC
        LIMIT 100
      `).all(r) as Array<{
        id: string;
        repo: string;
        pr_number: number;
        title: string;
        body: string;
        detected_at: number;
        accepted: -1 | 0 | 1;
      }>;

      const relatedFilesRows = db.prepare(`
        SELECT pr_number, json_group_array(file_path) as files_json
        FROM file_touch_index
        WHERE repo = ?
        GROUP BY pr_number
      `).all(r) as Array<{ pr_number: number; files_json: string | null }>;

      const relatedFilesByPr = new Map(
        relatedFilesRows.map((row) => [row.pr_number, parseJsonArray(row.files_json)]),
      );

      res.json({
        decisions: decisions.map((decision) => ({
          ...decision,
          related_files: relatedFilesByPr.get(decision.pr_number) ?? [],
        })),
      });
    } catch (err) {
      res.status(500).json({ error: 'DB error', message: (err as Error).message });
    }
  });

  // POST /api/decisions/:id
  app.post('/api/decisions/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] ?? '' : req.params.id ?? '';
    const action = req.body?.action as 'accept' | 'dismiss' | undefined;

    if (!id) {
      res.status(400).json({ error: 'id is required' });
      return;
    }
    if (action !== 'accept' && action !== 'dismiss') {
      res.status(400).json({ error: 'action must be "accept" or "dismiss"' });
      return;
    }

    try {
      const db = getDb();
      if (action === 'accept') acceptDecision(db, id);
      if (action === 'dismiss') dismissDecision(db, id);

      const decision = db.prepare(`
        SELECT id, repo, pr_number, title, body, detected_at, accepted
        FROM harvested_decisions
        WHERE id = ?
      `).get(id) as {
        id: string;
        repo: string;
        pr_number: number;
        title: string;
        body: string;
        detected_at: number;
        accepted: -1 | 0 | 1;
      } | undefined;

      if (!decision) {
        res.status(404).json({ error: 'Decision not found' });
        return;
      }

      const relatedFiles = db.prepare(`
        SELECT json_group_array(file_path) as files_json
        FROM file_touch_index
        WHERE repo = ? AND pr_number = ?
      `).get(decision.repo, decision.pr_number) as { files_json: string | null } | undefined;

      res.json({
        ok: true,
        decision: {
          ...decision,
          related_files: parseJsonArray(relatedFiles?.files_json ?? null),
        },
      });
    } catch (err) {
      res.status(500).json({ error: 'DB error', message: (err as Error).message });
    }
  });

  // GET /api/atlas?repo=&focus=&depth=
  app.get('/api/atlas', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const focus = req.query.focus as string | undefined;
    const depth = req.query.depth ? parseInt(req.query.depth as string) : undefined;
    try {
      const result = await sendToDaemon('get_atlas_graph', { repo: r, focus, depth });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // GET /api/atlas/overlay?repo=&hours= — PR files + conflicts + recent commits for atlas overlay
  app.get('/api/atlas/overlay', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const hours = Math.min(Math.max(parseInt(req.query.hours as string) || 4, 1), 720); // 1h to 30d, default 4h
    try {
      const db = getDb();

      // Get files touched by active PRs
      const prFiles = db.prepare(`
        SELECT f.file_path, f.pr_number, f.author_login, f.branch,
               f.additions, f.deletions
        FROM file_touch_index f
        JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
        WHERE f.repo = ? AND p.state = 'open' AND p.is_stale = 0
      `).all(r) as Array<{
        file_path: string; pr_number: number; author_login: string;
        branch: string; additions: number; deletions: number;
      }>;

      // Get conflicts with file info
      const conflicts = db.prepare(`
        SELECT shared_files, severity, branch_a, branch_b, author_a, author_b
        FROM conflict_alerts
        WHERE repo = ? AND acknowledged_at IS NULL
      `).all(r) as Array<{
        shared_files: string; severity: string;
        branch_a: string; branch_b: string; author_a: string; author_b: string;
      }>;

      // Expand conflicts to per-file entries
      const conflictFiles: Array<{
        file_path: string; severity: string;
        branch_a: string; branch_b: string; author_a: string; author_b: string;
      }> = [];
      for (const c of conflicts) {
        let files: string[] = [];
        try { files = JSON.parse(c.shared_files); } catch {}
        for (const f of files) {
          conflictFiles.push({
            file_path: f, severity: c.severity,
            branch_a: c.branch_a, branch_b: c.branch_b,
            author_a: c.author_a, author_b: c.author_b,
          });
        }
      }

      const totalPrs = new Set(prFiles.map(f => f.pr_number)).size;

      // Get recently committed files (actual work on main + branches)
      let recentFiles: Array<{ file_path: string; author: string; commits: number; last_touched: string }> = [];
      try {
        const { execSync } = await import('node:child_process');
        const raw = execSync(
          `git log --all --since="${hours} hours ago" --name-only --pretty=format:"COMMIT:%an:%at" --diff-filter=ACDMR`,
          { encoding: 'utf-8', timeout: 10000, maxBuffer: 2 * 1024 * 1024 }
        );

        // First pass: collect files per commit to detect bulk commits
        const commits: Array<{ author: string; ts: number; files: string[] }> = [];
        let current: { author: string; ts: number; files: string[] } | null = null;
        for (const line of raw.split('\n')) {
          if (line.startsWith('COMMIT:')) {
            if (current) commits.push(current);
            const parts = line.split(':');
            current = { author: parts[1] ?? '', ts: parseInt(parts[2] ?? '0'), files: [] };
          } else if (line.trim() && current) {
            current.files.push(line.trim());
          }
        }
        if (current) commits.push(current);

        // Second pass: aggregate per file, skipping bulk commits (30+ files)
        const fileActivity = new Map<string, { authors: Set<string>; commits: number; lastTs: number }>();
        for (const commit of commits) {
          if (commit.files.length >= 30) continue; // skip bulk/initial commits
          for (const fp of commit.files) {
            let entry = fileActivity.get(fp);
            if (!entry) { entry = { authors: new Set(), commits: 0, lastTs: 0 }; fileActivity.set(fp, entry); }
            entry.authors.add(commit.author);
            entry.commits++;
            if (commit.ts > entry.lastTs) entry.lastTs = commit.ts;
          }
        }

        // For short windows (<=12h), 1 commit is enough; for longer windows require 2+
        const minCommits = hours <= 12 ? 1 : 2;
        recentFiles = [...fileActivity.entries()]
          .filter(([, info]) => info.commits >= minCommits)
          .sort((a, b) => b[1].commits - a[1].commits)
          .slice(0, 200)
          .map(([fp, info]) => ({
            file_path: fp,
            author: [...info.authors].join(', '),
            commits: info.commits,
            last_touched: new Date(info.lastTs * 1000).toISOString(),
          }));
      } catch { /* git not available or not a repo */ }

      res.json({ pr_files: prFiles, conflicts: conflictFiles, total_prs: totalPrs, recent_files: recentFiles });
    } catch (err) {
      res.json({ pr_files: [], conflicts: [], total_prs: 0, recent_files: [] });
    }
  });

  // GET /api/atlas/node-detail?repo=&file=
  app.get('/api/atlas/node-detail', (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const file = req.query.file as string;
    if (!file) { res.status(400).json({ error: 'file is required' }); return; }
    try {
      const db = getDb();
      const detail = getFileDetail(db, r, file);
      res.json(detail);
    } catch (err) {
      res.status(500).json({ error: 'Query error', message: (err as Error).message });
    }
  });

  // GET /api/code-graph?repo=
  app.get('/api/code-graph', (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const db = getDb();

      // All symbols
      const symbols = db.prepare(`
        SELECT id, name, kind, file_path, start_line, end_line, is_exported, parent_id, parameter_count, return_type, is_async
        FROM symbols WHERE repo = ?
      `).all(r) as Array<{
        id: string; name: string; kind: string; file_path: string;
        start_line: number; end_line: number; is_exported: number;
        parent_id: string | null; parameter_count: number;
        return_type: string | null; is_async: number;
      }>;

      // All refs (calls + structural)
      const refs = db.prepare(`
        SELECT source_id, target_id, type, confidence, resolution_tier
        FROM symbol_refs WHERE repo = ?
      `).all(r) as Array<{
        source_id: string; target_id: string; type: string; confidence: number; resolution_tier: number;
      }>;

      // Caller counts (incoming edges)
      const callerCounts = db.prepare(`
        SELECT target_id, COUNT(*) as cnt
        FROM symbol_refs WHERE repo = ? AND type = 'calls'
        GROUP BY target_id
      `).all(r) as Array<{ target_id: string; cnt: number }>;
      const callerMap = new Map(callerCounts.map(c => [c.target_id, c.cnt]));

      // Callee counts (outgoing edges)
      const calleeCounts = db.prepare(`
        SELECT source_id, COUNT(*) as cnt
        FROM symbol_refs WHERE repo = ? AND type = 'calls'
        GROUP BY source_id
      `).all(r) as Array<{ source_id: string; cnt: number }>;
      const calleeMap = new Map(calleeCounts.map(c => [c.source_id, c.cnt]));

      const nodes = symbols.map(s => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        filePath: s.file_path,
        dir: s.file_path.split('/').slice(0, 3).join('/'),
        startLine: s.start_line,
        endLine: s.end_line,
        isExported: !!s.is_exported,
        parentId: s.parent_id,
        paramCount: s.parameter_count,
        returnType: s.return_type,
        isAsync: !!s.is_async,
        callerCount: callerMap.get(s.id) ?? 0,
        calleeCount: calleeMap.get(s.id) ?? 0,
      }));

      const edges = refs.map(r => ({
        source: r.source_id,
        target: r.target_id,
        type: r.type,
        confidence: r.confidence,
        tier: r.resolution_tier,
      }));

      res.json({
        nodes,
        edges,
        meta: {
          totalSymbols: nodes.length,
          totalEdges: edges.length,
          functions: nodes.filter(n => n.kind === 'function').length,
          classes: nodes.filter(n => n.kind === 'class').length,
          methods: nodes.filter(n => n.kind === 'method').length,
          interfaces: nodes.filter(n => n.kind === 'interface').length,
          files: nodes.filter(n => n.kind === 'file').length,
          folders: nodes.filter(n => n.kind === 'folder').length,
        },
      });
    } catch (err) {
      res.status(500).json({ error: 'Query error', message: (err as Error).message });
    }
  });

  // GET /api/code-graph/files?repo= — file tree structure
  app.get('/api/code-graph/files', (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    try {
      const db = getDb();
      const files = db.prepare(`
        SELECT file_path,
          (SELECT COUNT(*) FROM symbols s WHERE s.repo = f.repo AND s.file_path = f.file_path AND s.kind NOT IN ('file','folder')) as symbol_count
        FROM symbols f WHERE f.repo = ? AND f.kind = 'file' ORDER BY f.file_path
      `).all(r) as Array<{ file_path: string; symbol_count: number }>;
      res.json({ files });
    } catch (err) {
      res.status(500).json({ error: 'Query error', message: (err as Error).message });
    }
  });

  // GET /api/code-graph/file-content?repo=&path= — full file content
  app.get('/api/code-graph/file-content', (req: Request, res: Response) => {
    const filePath = req.query.path as string;
    if (!filePath) { res.status(400).json({ error: 'path required' }); return; }
    try {
      const fullPath = join(process.cwd(), filePath);
      const content = readFileSync(fullPath, 'utf-8');
      const r = (req.query.repo as string) || repo;
      const db = getDb();
      const symbols = db.prepare(`
        SELECT name, kind, start_line, end_line FROM symbols
        WHERE repo = ? AND file_path = ? AND kind NOT IN ('file','folder')
        ORDER BY start_line
      `).all(r, filePath) as Array<{ name: string; kind: string; start_line: number; end_line: number }>;
      res.json({ filePath, content, symbols });
    } catch (err) {
      res.status(500).json({ error: 'File read error', message: (err as Error).message });
    }
  });

  // GET /api/code-graph/symbol?repo=&id=
  app.get('/api/code-graph/symbol', (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const symbolId = req.query.id as string;
    if (!symbolId) { res.status(400).json({ error: 'id is required' }); return; }
    try {
      const db = getDb();
      const sym = db.prepare('SELECT * FROM symbols WHERE id = ? AND repo = ?').get(symbolId, r) as any;
      if (!sym) { res.status(404).json({ error: 'Symbol not found' }); return; }

      const callers = db.prepare(`
        SELECT s.id, s.name, s.kind, s.file_path as filePath, r.confidence
        FROM symbol_refs r JOIN symbols s ON s.id = r.source_id
        WHERE r.target_id = ? AND r.type = 'calls'
        ORDER BY r.confidence DESC LIMIT 20
      `).all(symbolId) as any[];

      const callees = db.prepare(`
        SELECT s.id, s.name, s.kind, s.file_path as filePath, r.confidence
        FROM symbol_refs r JOIN symbols s ON s.id = r.target_id
        WHERE r.source_id = ? AND r.type = 'calls'
        ORDER BY r.confidence DESC LIMIT 20
      `).all(symbolId) as any[];

      // Always read from file with 20-line context above and below
      let content = null;
      if (sym.file_path && sym.start_line > 0) {
        try {
          const fullPath = join(process.cwd(), sym.file_path);
          const fileContent = readFileSync(fullPath, 'utf-8');
          const lines = fileContent.split('\n');
          // Show 20 lines before + the symbol + 20 lines after
          const contextBefore = 20;
          const contextAfter = 20;
          const start = Math.max(0, sym.start_line - 1 - contextBefore);
          const symEnd = sym.end_line > 9000 ? lines.length : sym.end_line;
          const end = Math.min(lines.length, symEnd + contextAfter);
          content = lines.slice(start, end).join('\n');
          if (content.length > 5000) content = content.slice(0, 5000) + '\n// ... truncated';
          // Store the actual start line number for the context window
          (sym as any)._contextStartLine = start + 1;
        } catch { /* file not accessible */ }
      }

      res.json({
        symbol: {
          id: sym.id, name: sym.name, kind: sym.kind, filePath: sym.file_path,
          startLine: sym.start_line, endLine: sym.end_line,
          isExported: !!sym.is_exported, paramCount: sym.parameter_count,
          returnType: sym.return_type, isAsync: !!sym.is_async,
          content,
          contextStartLine: (sym as any)._contextStartLine ?? sym.start_line,
        },
        callers,
        callees,
        callerCount: callers.length,
        calleeCount: callees.length,
      });
    } catch (err) {
      res.status(500).json({ error: 'Query error', message: (err as Error).message });
    }
  });

  // GET /api/file-owners?repo=&file_path=
  app.get('/api/file-owners', async (req: Request, res: Response) => {
    const r = (req.query.repo as string) || repo;
    const file_path = req.query.file_path as string;
    if (!file_path) { res.status(400).json({ error: 'file_path is required' }); return; }
    try {
      const result = await sendToDaemon('get_file_owners', { repo: r, file_path });
      res.json(result);
    } catch (err) {
      res.status(503).json({ error: 'Daemon unavailable', message: (err as Error).message });
    }
  });

  // ── Git Activity endpoints (local git, no GitHub API needed) ──

  // GET /api/activity?days=30
  app.get('/api/activity', (_req: Request, res: Response) => {
    const days = _req.query.days ? parseInt(_req.query.days as string) : 30;
    try {
      const branches = parseGitBranches(process.cwd());
      const stats = getRepoStats(process.cwd(), days);

      // Try GitHub API commits from daemon DB first (shows ALL teammates)
      let commits: ReturnType<typeof parseGitLog>;
      try {
        const { getDb } = require('../../db/index.js');
        const { getRecentCommits } = require('../../db/queries/repo_commits.js');
        const db = getDb();
        const teamCommits = getRecentCommits(db, repo, days);
        if (teamCommits.length > 0) {
          commits = teamCommits.map((c: any) => ({
            hash: c.sha,
            short_hash: c.short_sha,
            author_name: c.author_name,
            author_email: '',
            timestamp: c.committed_at,
            message: c.message,
            branch: c.branch ?? 'main',
            files: [],
          }));
        } else {
          commits = parseGitLog(process.cwd(), days);
        }
      } catch {
        // Fallback to local git
        commits = parseGitLog(process.cwd(), days);
      }

      res.json({ commits, branches, stats });
    } catch (err) {
      res.status(500).json({ error: 'Git error', message: (err as Error).message });
    }
  });

  // GET /api/activity/recent-files?days=7
  app.get('/api/activity/recent-files', (_req: Request, res: Response) => {
    const days = _req.query.days ? parseInt(_req.query.days as string) : 7;
    try {
      const commits = parseGitLog(process.cwd(), days);
      // Build map of file → { commit_count, last_changed, authors }
      const fileMap = new Map<string, { commit_count: number; last_changed: number; authors: Set<string> }>();
      for (const c of commits) {
        for (const f of c.files) {
          const entry = fileMap.get(f.path) ?? { commit_count: 0, last_changed: 0, authors: new Set() };
          entry.commit_count++;
          entry.last_changed = Math.max(entry.last_changed, c.timestamp);
          entry.authors.add(c.author_name);
          fileMap.set(f.path, entry);
        }
      }
      const files = [...fileMap.entries()]
        .map(([path, data]) => ({ path, commit_count: data.commit_count, last_changed: data.last_changed, authors: [...data.authors] }))
        .sort((a, b) => b.last_changed - a.last_changed);
      res.json({ files });
    } catch (err) {
      res.status(500).json({ error: 'Git error', message: (err as Error).message });
    }
  });

  // ── Code Intelligence API ──────────────────────────────────────────────────

  // GET /api/code-intel/search?q=auth&limit=30
  app.get('/api/code-intel/search', (req: Request, res: Response) => {
    const q = req.query.q as string;
    if (!q) { res.status(400).json({ error: 'q is required' }); return; }
    const limit = req.query.limit ? parseInt(req.query.limit as string) : 30;
    try { res.json({ results: searchSymbols(getDb(), repo, q, limit) }); }
    catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/impact?symbol=validateToken&direction=upstream&depth=3
  app.get('/api/code-intel/impact', (req: Request, res: Response) => {
    const name = req.query.symbol as string;
    const file = req.query.file as string | undefined;
    if (!name) { res.status(400).json({ error: 'symbol is required' }); return; }
    const direction = (req.query.direction as string) === 'downstream' ? 'downstream' : 'upstream';
    const depth = req.query.depth ? parseInt(req.query.depth as string) : 3;
    try {
      const db = getDb();
      const symbolId = findSymbolByName(db, repo, name, file);
      if (!symbolId) { res.status(404).json({ error: `Symbol "${name}" not found` }); return; }
      res.json(getImpact(db, repo, symbolId, direction, depth));
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/trace?symbol=handleRequest&depth=4
  app.get('/api/code-intel/trace', (req: Request, res: Response) => {
    const name = req.query.symbol as string;
    const file = req.query.file as string | undefined;
    if (!name) { res.status(400).json({ error: 'symbol is required' }); return; }
    const depth = req.query.depth ? parseInt(req.query.depth as string) : 4;
    try {
      const db = getDb();
      const symbolId = findSymbolByName(db, repo, name, file);
      if (!symbolId) { res.status(404).json({ error: `Symbol "${name}" not found` }); return; }
      res.json(getCallTree(db, repo, symbolId, depth));
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/hotspots?limit=20
  app.get('/api/code-intel/hotspots', (_req: Request, res: Response) => {
    const limit = _req.query.limit ? parseInt(_req.query.limit as string) : 20;
    try { res.json({ hotspots: getHotspots(getDb(), repo, limit) }); }
    catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/unused
  app.get('/api/code-intel/unused', (_req: Request, res: Response) => {
    try { res.json({ unused: getUnusedExports(getDb(), repo) }); }
    catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/deps?file=src/auth/middleware.ts
  app.get('/api/code-intel/deps', (req: Request, res: Response) => {
    const file = req.query.file as string;
    if (!file) { res.status(400).json({ error: 'file is required' }); return; }
    try { res.json(getFileDependencies(getDb(), repo, file)); }
    catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/stats
  app.get('/api/code-intel/stats', (_req: Request, res: Response) => {
    try { res.json(getCodeIntelStats(getDb(), repo)); }
    catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/hybrid-search?q=auth&limit=30 — BM25 + RRF hybrid search
  app.get('/api/code-intel/hybrid-search', async (req: Request, res: Response) => {
    const q = req.query.q as string;
    if (!q) { res.status(400).json({ error: 'q is required' }); return; }
    const limit = parseInt(req.query.limit as string) || 30;
    try { res.json({ results: await hybridSearch(getDb(), repo, q, limit) }); }
    catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/communities — functional community clusters
  app.get('/api/code-intel/communities', (_req: Request, res: Response) => {
    try {
      const result = getStoredCommunities(getDb(), repo, 200, 50);
      res.json({
        communities: result.communities.map(c => ({
          id: c.id, label: c.label, symbolCount: c.symbolCount, cohesion: c.cohesion,
          members: c.members.slice(0, 50), // Limit member list for API response
        })),
        modularity: result.modularity,
        totalCommunities: result.total,
      });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/processes — execution flow detection
  app.get('/api/code-intel/processes', (_req: Request, res: Response) => {
    try {
      const result = detectProcesses(getDb(), repo);
      res.json({
        processes: result.processes,
        stats: result.stats,
      });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/framework — framework detection + routes
  app.get('/api/code-intel/framework', (_req: Request, res: Response) => {
    try {
      const result = detectFramework(getDb(), repo, process.cwd());
      res.json(result);
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // POST /api/code-intel/changes — detect changed symbols from hunks
  app.post('/api/code-intel/changes', (req: Request, res: Response) => {
    const hunks = req.body?.hunks as Array<{ filePath: string; startLine: number; endLine: number }>;
    if (!hunks || !Array.isArray(hunks)) {
      res.status(400).json({ error: 'hunks array is required' });
      return;
    }
    try {
      const changed = detectChangedSymbols(getDb(), repo, hunks);
      res.json({ changed, count: changed.length });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // POST /api/code-intel/embed — generate embeddings for all symbols
  app.post('/api/code-intel/embed', async (_req: Request, res: Response) => {
    try {
      const result = await generateEmbeddings(getDb(), repo);
      res.json({ ...result, embeddingReady: isEmbeddingReady() });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/embed/status — check embedding model status
  app.get('/api/code-intel/embed/status', (_req: Request, res: Response) => {
    try {
      const count = (getDb().prepare(
        'SELECT COUNT(*) as c FROM symbol_embeddings WHERE repo = ?'
      ).get(repo) as any)?.c ?? 0;
      res.json({ ready: isEmbeddingReady(), embeddedSymbols: count });
    } catch {
      res.json({ ready: isEmbeddingReady(), embeddedSymbols: 0 });
    }
  });

  // Try to initialize embedding model in background (non-blocking)
  initEmbeddingModel().catch(() => { /* model download may fail — that's ok */ });

  // POST /api/code-intel/rename — preview or apply multi-file rename
  app.post('/api/code-intel/rename', (req: Request, res: Response) => {
    const { old_name, new_name, file, apply, min_confidence } = req.body as {
      old_name: string; new_name: string; file?: string;
      apply?: boolean; min_confidence?: 'graph' | 'import' | 'text';
    };
    if (!old_name || !new_name) {
      res.status(400).json({ error: 'old_name and new_name required' });
      return;
    }
    try {
      const preview = previewRename(getDb(), repo, process.cwd(), old_name, new_name, file);
      if (apply) {
        const result = applyRename(process.cwd(), preview, min_confidence ?? 'import');
        res.json({ preview, applied: result });
      } else {
        res.json({ preview });
      }
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/shape-check — API response shape vs consumer mismatches
  app.get('/api/code-intel/shape-check', (_req: Request, res: Response) => {
    try {
      const results = shapeCheck(getDb(), repo, process.cwd());
      const totalMismatches = results.reduce((sum, r) => sum + r.mismatches.length, 0);
      res.json({ routes: results, total_routes: results.length, total_mismatches: totalMismatches });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/api-impact?path=/api/users&method=GET
  app.get('/api/code-intel/api-impact', (req: Request, res: Response) => {
    const path = req.query.path as string;
    const method = req.query.method as string | undefined;
    if (!path) { res.status(400).json({ error: 'path is required' }); return; }
    try {
      const result = apiImpact(getDb(), repo, process.cwd(), path, method);
      if (!result) { res.status(404).json({ error: 'route not found' }); return; }
      res.json(result);
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // POST /api/code-intel/cypher — Cypher-like graph query
  app.post('/api/code-intel/cypher', (req: Request, res: Response) => {
    const { query, limit } = req.body as { query: string; limit?: number };
    if (!query) { res.status(400).json({ error: 'query required', schema: graphQuerySchema() }); return; }
    try {
      const result = runGraphQuery(getDb(), repo, query, limit ?? 100);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message, schema: graphQuerySchema() });
    }
  });

  // GET /api/code-intel/cypher/schema
  app.get('/api/code-intel/cypher/schema', (_req: Request, res: Response) => {
    res.type('text/plain').send(graphQuerySchema());
  });

  // GET /api/code-intel/mro — compute MRO for all classes
  app.get('/api/code-intel/mro', (_req: Request, res: Response) => {
    try {
      const result = computeMRO(getDb(), repo);
      res.json({
        total_classes: result.entries.length,
        override_edges_created: result.overrideEdgesCreated,
        sample: result.entries.slice(0, 20).map(e => ({
          className: e.className,
          strategy: e.strategy,
          mro: e.mro,
          method_count: e.methodResolutions.size,
        })),
      });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/coverage — test coverage stats
  app.get('/api/code-intel/coverage', (_req: Request, res: Response) => {
    try {
      const stats = getCoverageStats(getDb(), repo);
      res.json(stats);
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // POST /api/code-intel/coverage/rebuild — rebuild test coverage map
  app.post('/api/code-intel/coverage/rebuild', (_req: Request, res: Response) => {
    try {
      const result = buildTestCoverage(getDb(), repo);
      res.json(result);
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // POST /api/code-intel/test-impact — which tests are affected by changes?
  app.post('/api/code-intel/test-impact', (req: Request, res: Response) => {
    const { symbol_ids } = req.body as { symbol_ids: string[] };
    if (!Array.isArray(symbol_ids)) { res.status(400).json({ error: 'symbol_ids array required' }); return; }
    try {
      const impact = getTestImpact(getDb(), repo, symbol_ids);
      res.json({ tests: impact, count: impact.length });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // GET /api/code-intel/reexport?importer=&name=
  app.get('/api/code-intel/reexport', (req: Request, res: Response) => {
    const importer = req.query.importer as string;
    const name = req.query.name as string;
    if (!importer || !name) { res.status(400).json({ error: 'importer and name required' }); return; }
    try {
      const resolved = resolveReExport(getDb(), repo, importer, name);
      res.json(resolved ?? { error: 'not resolvable' });
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });

  // POST /api/code-intel/field-chain — resolve a field access chain
  app.post('/api/code-intel/field-chain', (req: Request, res: Response) => {
    const { receiverType, chain } = req.body as { receiverType: string; chain: string[] };
    if (!receiverType || !Array.isArray(chain)) { res.status(400).json({ error: 'receiverType and chain[] required' }); return; }
    try {
      const result = resolveFieldChain(getDb(), repo, receiverType, chain);
      res.json(result);
    } catch (err) { res.status(500).json({ error: (err as Error).message }); }
  });
}
