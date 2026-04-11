import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { sendToDaemon } from './daemon-client.js';
import { getDb } from '../db/index.js';
import { getOpenConflicts } from '../db/queries/conflicts.js';
import { getFileTouchesForBranch } from '../db/queries/file_touch_index.js';
import { getPullRequests } from '../db/queries/pull_requests.js';
import { getRateLimit } from '../db/queries/rate_limit.js';
import type { FileTouchEntry, PullRequest } from '../types.js';

/**
 * Registers devsync_who_is_on, devsync_suggestions, devsync_status on the server.
 */
export function registerAdditionalTools(server: McpServer): void {

  // ─── Tool: devsync_who_is_on ───────────────────────────────────────────────
  server.tool(
    'devsync_who_is_on',
    'Find out which teammates are currently working on a specific file. Returns a list of developers with open PRs that touch the given file path, along with their branch names and change counts.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      file: z.string().describe('File path relative to repo root, e.g. "src/auth/middleware.ts"'),
    },
    async ({ repo, file }) => {
      const result = await sendToDaemon<{
        entries: Array<FileTouchEntry & { pr_title: string; pr_state: string }>;
        file: string;
      }>('who_is_on', { repo, file });

      if (result.entries.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `No one else has \`${file}\` in an open PR right now.`,
            },
          ],
        };
      }

      const lines = [`# Who is working on \`${file}\``, ''];
      for (const e of result.entries) {
        lines.push(`**@${e.author_login}** — \`${e.branch}\``);
        lines.push(`  PR: "${e.pr_title}" (+${e.additions}/-${e.deletions} lines)`);
        lines.push('');
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  // ─── Tool: devsync_suggestions ────────────────────────────────────────────
  server.tool(
    'devsync_suggestions',
    'Get personalized sync recommendations for a branch before you start coding or push. Tells you if you need to rebase, if there are conflicts with teammates, or which PRs to review first.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z
        .string()
        .optional()
        .describe('Your current branch name. If omitted, suggestions are repo-wide.'),
    },
    async ({ repo, branch }) => {
      const db = getDb();
      const now = Math.floor(Date.now() / 1000);

      const suggestions: Array<{ priority: number; label: string; message: string }> = [];

      // Get all open non-stale PRs
      const allPRs = getPullRequests(db, repo, 'open').filter((p) => !p.is_stale);

      if (branch) {
        // Find the PR for this branch
        const myPR = allPRs.find((p) => p.head_branch === branch);

        // Check conflicts involving this branch
        const conflicts = getOpenConflicts(db, repo).filter(
          (c) => c.branch_a === branch || c.branch_b === branch,
        );

        for (const c of conflicts) {
          const otherAuthor = c.branch_a === branch ? c.author_b : c.author_a;
          const otherPr = c.branch_a === branch ? c.pr_number_b : c.pr_number_a;
          const filesStr = c.shared_files.slice(0, 3).join(', ');
          const priority = c.severity === 'critical' ? 1 : c.severity === 'high' ? 2 : 3;

          suggestions.push({
            priority,
            label: c.severity === 'critical' || c.severity === 'high' ? 'URGENT' : 'REVIEW',
            message:
              `Coordinate with @${otherAuthor} (PR #${otherPr}) — ` +
              `you both touch \`${filesStr}\`${c.shared_files.length > 3 ? ` +${c.shared_files.length - 3} more` : ''}.`,
          });
        }

        // Staleness check
        if (myPR?.last_commit_at) {
          const daysSinceCommit = (now - myPR.last_commit_at) / 86400;
          if (daysSinceCommit > 7) {
            suggestions.push({
              priority: 4,
              label: 'REBASE',
              message: `Your branch hasn't been updated in ${Math.floor(daysSinceCommit)} days. Consider rebasing onto \`${myPR.base_branch}\`.`,
            });
          }
        }

        // Check if other PRs touch files you touch
        const myFiles = new Set(
          getFileTouchesForBranch(db, repo, branch).map((f) => f.file_path),
        );

        if (myFiles.size > 0) {
          const overlapping = allPRs.filter(
            (p) =>
              p.head_branch !== branch &&
              getFileTouchesForBranch(db, repo, p.head_branch).some((f) =>
                myFiles.has(f.file_path),
              ),
          );

          for (const pr of overlapping.slice(0, 3)) {
            const alreadyConflict = conflicts.some(
              (c) => c.pr_number_a === pr.pr_number || c.pr_number_b === pr.pr_number,
            );
            if (!alreadyConflict) {
              suggestions.push({
                priority: 5,
                label: 'FYI',
                message: `PR #${pr.pr_number} by @${pr.author_login} (\`${pr.head_branch}\`) also touches files in your branch.`,
              });
            }
          }
        }
      } else {
        // Repo-wide: summarize all conflicts
        const allConflicts = getOpenConflicts(db, repo);
        if (allConflicts.length > 0) {
          suggestions.push({
            priority: 1,
            label: 'INFO',
            message: `${allConflicts.length} active conflict${allConflicts.length > 1 ? 's' : ''} in this repo. Run devsync_conflicts for details.`,
          });
        }
        if (allPRs.length > 0) {
          suggestions.push({
            priority: 10,
            label: 'INFO',
            message: `${allPRs.length} open PR${allPRs.length > 1 ? 's' : ''} active. Use devsync_context for a full overview.`,
          });
        }
      }

      if (suggestions.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: branch
                ? `No issues detected for \`${branch}\`. You're good to go!`
                : `No active conflicts in ${repo}. Team is in sync!`,
            },
          ],
        };
      }

      suggestions.sort((a, b) => a.priority - b.priority);

      const lines = [
        branch ? `# Sync suggestions for \`${branch}\`` : `# Sync suggestions for ${repo}`,
        '',
      ];

      for (const s of suggestions) {
        lines.push(`**[${s.label}]** ${s.message}`);
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  // ─── Tool: devsync_my_context ─────────────────────────────────────────────
  server.tool(
    'devsync_my_context',
    'Get personalized context for your current branch: your open PR, files you\'re touching, any conflicts with teammates, and who historically owns those files. Use this at the start of a coding session.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z.string().optional().describe('Your current branch. If omitted, uses your git HEAD branch.'),
    },
    async ({ repo, branch }) => {
      const result = await sendToDaemon<{
        branch: string | undefined;
        my_pr: Record<string, unknown> | null;
        my_files: Array<{ file_path: string; additions: number; deletions: number }>;
        conflicts: Array<{ severity: string; branch_a: string; branch_b: string; author_a: string; author_b: string; shared_files: string }>;
        file_owners: Record<string, Array<{ author_login: string; pr_count: number; total_lines: number }>>;
        sync_complete: boolean;
        data_age_seconds: number | null;
      }>('get_my_context', { repo, branch });

      const lines: string[] = [];

      if (result.my_pr) {
        const pr = result.my_pr as Record<string, unknown>;
        const draft = pr['is_draft'] ? ' [DRAFT]' : '';
        const review = pr['review_decision'] ? ` · ${pr['review_decision']}` : '';
        const ci = pr['ci_status'] ? ` · CI:${pr['ci_status']}` : '';
        lines.push(`# Your Branch: \`${result.branch}\`${draft}`);
        lines.push(`PR #${pr['pr_number']}: "${pr['title']}"${review}${ci}`);
        lines.push('');
      } else if (result.branch) {
        lines.push(`# Branch: \`${result.branch}\` (no open PR)`);
        lines.push('');
      }

      if (result.my_files.length > 0) {
        lines.push(`**Files you're touching (${result.my_files.length}):**`);
        for (const f of result.my_files.slice(0, 8)) {
          const owners = result.file_owners[f.file_path];
          const ownerNote = owners?.length ? ` — owned by @${owners[0].author_login}` : '';
          lines.push(`  \`${f.file_path}\` (+${f.additions}/-${f.deletions})${ownerNote}`);
        }
        if (result.my_files.length > 8) lines.push(`  ...and ${result.my_files.length - 8} more`);
        lines.push('');
      }

      if (result.conflicts.length > 0) {
        lines.push(`**⚠ Conflicts (${result.conflicts.length}):**`);
        for (const c of result.conflicts) {
          const other = c.branch_a === result.branch ? `@${c.author_b} (${c.branch_b})` : `@${c.author_a} (${c.branch_a})`;
          const files = (() => { try { return JSON.parse(c.shared_files) as string[]; } catch { return [] as string[]; } })();
          lines.push(`  **[${c.severity.toUpperCase()}]** with ${other} — ${files.slice(0, 2).join(', ')}${files.length > 2 ? ` +${files.length - 2} more` : ''}`);
        }
        lines.push('');
      } else if (result.my_files.length > 0) {
        lines.push('**✓ No conflicts with teammates**');
        lines.push('');
      }

      if (!result.sync_complete) {
        lines.push('_DevSync is still syncing. Data may be incomplete._');
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') || 'No branch context available. Run with a branch name.' }] };
    },
  );

  // ─── Tool: devsync_blast_radius ────────────────────────────────────────────
  server.tool(
    'devsync_blast_radius',
    'Analyze the blast radius of a PR — which files it touches, which other PRs overlap, and existing conflicts. Use before merging or reviewing a PR.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pr_number: z.number().describe('The PR number to analyze'),
    },
    async ({ repo, pr_number }) => {
      const result = await sendToDaemon<{
        pr: Record<string, unknown> | null;
        files: Array<{ file_path: string; additions: number; deletions: number }>;
        overlapping_prs: Array<{ pr_number: number; author_login: string; file_path: string; head_branch: string; title: string; is_stale: number }>;
        conflicts: Array<{ severity: string; branch_a: string; branch_b: string; author_a: string; author_b: string; reasons: string }>;
      }>('get_blast_radius', { repo, pr_number });

      if (!result.pr) {
        return { content: [{ type: 'text' as const, text: `PR #${pr_number} not found in DevSync cache. Make sure the daemon has synced.` }] };
      }

      const pr = result.pr;
      const lines: string[] = [];
      const draft = pr['is_draft'] ? ' [DRAFT]' : '';
      lines.push(`# Blast Radius: PR #${pr_number}${draft}`);
      lines.push(`**"${pr['title']}"** by @${pr['author_login']} (\`${pr['head_branch']}\`)`);
      lines.push('');

      lines.push(`**Files touched (${result.files.length}):**`);
      for (const f of result.files.slice(0, 10)) {
        lines.push(`  \`${f.file_path}\` (+${f.additions}/-${f.deletions})`);
      }
      if (result.files.length > 10) lines.push(`  ...and ${result.files.length - 10} more`);
      lines.push('');

      // Deduplicate overlapping PRs
      const overlapByPr = new Map<number, { author_login: string; head_branch: string; title: string; files: string[]; is_stale: number }>();
      for (const o of result.overlapping_prs) {
        if (!overlapByPr.has(o.pr_number)) {
          overlapByPr.set(o.pr_number, { author_login: o.author_login, head_branch: o.head_branch, title: o.title, files: [], is_stale: o.is_stale });
        }
        overlapByPr.get(o.pr_number)!.files.push(o.file_path);
      }

      if (overlapByPr.size > 0) {
        lines.push(`**Overlapping PRs (${overlapByPr.size}):**`);
        for (const [prNum, info] of overlapByPr) {
          const stale = info.is_stale ? ' [stale]' : '';
          lines.push(`  PR #${prNum} @${info.author_login}${stale} — ${info.files.length} shared file${info.files.length !== 1 ? 's' : ''}`);
          lines.push(`    "${info.title}"`);
        }
        lines.push('');
      } else {
        lines.push('**✓ No overlapping open PRs**');
        lines.push('');
      }

      if (result.conflicts.length > 0) {
        lines.push(`**⚠ Active conflicts (${result.conflicts.length}):**`);
        for (const c of result.conflicts) {
          lines.push(`  **[${c.severity.toUpperCase()}]** ${c.branch_a} ↔ ${c.branch_b}`);
          if (c.reasons) {
            try {
              const reasons = JSON.parse(c.reasons) as string[];
              for (const r of reasons) lines.push(`    - ${r}`);
            } catch { /* skip */ }
          }
        }
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  // ─── Tool: devsync_catchup ─────────────────────────────────────────────────
  server.tool(
    'devsync_catchup',
    'See what your teammates merged while you were away — list of merged PRs with files changed. Useful when returning after time off or resuming work on a long-running branch.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      since_hours: z.number().optional().describe('How many hours back to look (default: since your last session or 168h/7 days)'),
    },
    async ({ repo, since_hours }) => {
      const since = since_hours ? Math.floor(Date.now() / 1000) - since_hours * 3600 : undefined;

      const result = await sendToDaemon<{
        merged_prs: Array<{ pr_number: number; author_login: string; merged_at: number; files: string[] }>;
        since: number;
        checkpoint: { last_active_at: number; last_seen_merged_at: number | null } | null;
      }>('get_catchup', { repo, since });

      if (result.merged_prs.length === 0) {
        const sinceDate = new Date(result.since * 1000).toLocaleDateString();
        return { content: [{ type: 'text' as const, text: `No merged PRs since ${sinceDate}. You're up to date!` }] };
      }

      const sinceDate = new Date(result.since * 1000).toLocaleDateString();
      const lines = [`# Catchup: ${result.merged_prs.length} PR${result.merged_prs.length !== 1 ? 's' : ''} merged since ${sinceDate}`, ''];

      for (const pr of result.merged_prs) {
        const when = new Date(pr.merged_at * 1000).toLocaleDateString();
        lines.push(`**PR #${pr.pr_number}** by @${pr.author_login} — merged ${when}`);
        lines.push(`  Files: ${pr.files.slice(0, 4).join(', ')}${pr.files.length > 4 ? ` +${pr.files.length - 4} more` : ''}`);
        lines.push('');
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  // ─── Tool: devsync_status ─────────────────────────────────────────────────
  server.tool(
    'devsync_status',
    'Check DevSync health: whether the daemon is running, how fresh the data is, GitHub API rate limit status, and the database location. Use this to diagnose issues.',
    {},
    async () => {
      try {
        const result = await sendToDaemon<{
          sync_complete: boolean;
          last_sync_at: number | null;
          data_age_seconds: number | null;
          rate_limit: { remaining: number; reset_at: number } | null;
          uptime_seconds: number;
          db_path: string;
          version: string;
        }>('get_status', {});

        const lines: string[] = ['# DevSync Status', ''];
        lines.push(`**Daemon**: running (uptime ${Math.floor(result.uptime_seconds / 60)}m)`);
        lines.push(`**Version**: ${result.version}`);
        lines.push(`**Sync**: ${result.sync_complete ? 'complete' : 'in progress...'}`);

        if (result.last_sync_at) {
          const ageMin = Math.floor((result.data_age_seconds ?? 0) / 60);
          lines.push(`**Last sync**: ${ageMin}m ago`);
        } else {
          lines.push(`**Last sync**: never (first run)`);
        }

        if (result.rate_limit) {
          const resetMin = Math.floor(
            (result.rate_limit.reset_at - Math.floor(Date.now() / 1000)) / 60,
          );
          lines.push(
            `**GitHub API**: ${result.rate_limit.remaining} requests remaining (resets in ${resetMin}m)`,
          );
        }

        lines.push(`**DB**: \`${result.db_path}\``);

        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: 'text' as const,
              text: `# DevSync Status\n\n**Daemon**: not running\n\nError: ${msg}\n\nRun \`devsync daemon start\` to start the daemon.`,
            },
          ],
        };
      }
    },
  );

  // ─── Tool: devsync_atlas_query ──────────────────────────────────────────────
  server.tool(
    'devsync_atlas_query',
    'Query the codebase activity graph. Find files that change together, trace connections between files, or explore module boundaries.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      query_type: z.enum(['neighborhood', 'blast', 'path', 'cluster']).describe(
        'neighborhood: files connected to target by co-change. blast: impact radius of a PR. path: shortest connection between two files. cluster: all files in a directory module.'
      ),
      target: z.string().describe('File path, PR number (for blast), or directory (for cluster)'),
      target_b: z.string().optional().describe('Second file path — only needed for "path" query'),
      depth: z.number().optional().describe('Max hops from target (default: 2)'),
    },
    async ({ repo, query_type, target, target_b, depth: queryDepth }) => {
      const graph = await sendToDaemon<{
        nodes: Array<{ id: string; dir: string; active_prs: number; authors: string[]; churn: number; conflict_severity: string | null; ownership: Array<{ author: string; weight: number }> }>;
        edges: Array<{ source: string; target: string; type: string; weight: number; severity?: string; reasons?: string[] }>;
        clusters: Array<{ id: string; node_count: number; has_conflict: boolean }>;
        meta: { total_files: number; total_prs: number; total_conflicts: number };
      }>('get_atlas_graph', { repo, focus: target, depth: queryDepth ?? 3 });

      const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));

      // Build adjacency for local graph algorithms
      const adj = new Map<string, Set<string>>();
      for (const e of graph.edges) {
        if (e.type !== 'co-change') continue;
        if (!adj.has(e.source)) adj.set(e.source, new Set());
        if (!adj.has(e.target)) adj.set(e.target, new Set());
        adj.get(e.source)!.add(e.target);
        adj.get(e.target)!.add(e.source);
      }

      function fmtNode(id: string, hopLabel?: string): string {
        const n = nodeMap.get(id);
        if (!n) return `- \`${id}\``;
        const owner = n.ownership[0] ? `, owned by @${n.ownership[0].author}` : '';
        const sev = n.conflict_severity ? ` ⚠ ${n.conflict_severity.toUpperCase()}` : '';
        const hop = hopLabel ? ` (${hopLabel})` : '';
        return `- \`${id}\` — ${n.active_prs} PR${n.active_prs !== 1 ? 's' : ''}${owner}${sev}${hop}`;
      }

      const lines: string[] = [];

      if (query_type === 'neighborhood') {
        const d = queryDepth ?? 2;
        lines.push(`# Neighborhood: ${target} (${d} hops)`, '');

        // BFS by hop level
        const visited = new Set<string>([target]);
        let frontier = [target];
        for (let hop = 1; hop <= d && frontier.length > 0; hop++) {
          const next: string[] = [];
          for (const node of frontier) {
            for (const nb of adj.get(node) ?? []) {
              if (!visited.has(nb)) { visited.add(nb); next.push(nb); }
            }
          }
          if (next.length > 0) {
            lines.push(`**Hop ${hop}:**`);
            for (const id of next.slice(0, 10)) lines.push(fmtNode(id));
            if (next.length > 10) lines.push(`- ...and ${next.length - 10} more`);
            lines.push('');
          }
          frontier = next;
        }
        if (lines.length <= 2) lines.push('No co-change connections found for this file.');

      } else if (query_type === 'blast') {
        lines.push(`# Blast Radius: ${target}`, '');
        lines.push(`**${graph.meta.total_files} files, ${graph.meta.total_conflicts} conflicts**`, '');

        const conflictNodes = graph.nodes.filter(n => n.conflict_severity);
        if (conflictNodes.length > 0) {
          lines.push('**Conflicts:**');
          for (const n of conflictNodes.slice(0, 8)) lines.push(fmtNode(n.id));
          lines.push('');
        }

        lines.push('**Files:**');
        const sorted = [...graph.nodes].sort((a, b) => b.churn - a.churn);
        for (const n of sorted.slice(0, 15)) lines.push(fmtNode(n.id));
        if (sorted.length > 15) lines.push(`- ...and ${sorted.length - 15} more`);

      } else if (query_type === 'path') {
        if (!target_b) {
          return { content: [{ type: 'text' as const, text: 'The `path` query requires `target_b` — the second file path.' }] };
        }
        lines.push(`# Path: ${target} → ${target_b}`, '');

        // BFS shortest path
        const parent = new Map<string, string>();
        const bfsVisited = new Set<string>([target]);
        const queue = [target];
        let found = false;
        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current === target_b) { found = true; break; }
          for (const nb of adj.get(current) ?? []) {
            if (!bfsVisited.has(nb)) {
              bfsVisited.add(nb);
              parent.set(nb, current);
              queue.push(nb);
            }
          }
        }

        if (found) {
          const path: string[] = [target_b];
          let step = target_b;
          while (parent.has(step)) { step = parent.get(step)!; path.unshift(step); }
          lines.push(`**${path.length} files in chain:**`);
          for (let i = 0; i < path.length; i++) {
            const prefix = i === 0 ? '→' : i === path.length - 1 ? '⇒' : '↓';
            lines.push(`${prefix} ${fmtNode(path[i])}`);
          }
        } else {
          lines.push('No co-change path found between these files.');
        }

      } else if (query_type === 'cluster') {
        const clusterNodes = graph.nodes.filter(n => n.dir === target || n.id.startsWith(target));
        lines.push(`# Cluster: ${target} (${clusterNodes.length} files)`, '');
        if (clusterNodes.length === 0) {
          lines.push('No files found in this directory.');
        } else {
          const sorted = [...clusterNodes].sort((a, b) => b.active_prs - a.active_prs);
          for (const n of sorted.slice(0, 20)) lines.push(fmtNode(n.id));
          if (sorted.length > 20) lines.push(`- ...and ${sorted.length - 20} more`);
        }
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );
}
