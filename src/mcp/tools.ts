import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { sendToDaemon } from './daemon-client.js';
import {
  briefParam,
  budgetParam,
  changeDelta,
  compact,
  estimateTokens,
  fmtSym,
  formatParam,
  isoDate,
  makePathShortener,
  maxItemsParam,
  resolveMaxItems,
  safeStringArray,
  shortPath,
  truncList,
  toolResult,
} from './compact.js';
import { getDb } from '../db/index.js';
import { getOpenConflicts } from '../db/queries/conflicts.js';
import { getFileTouchesForBranch } from '../db/queries/file_touch_index.js';
import { getPullRequests } from '../db/queries/pull_requests.js';
import type { FileTouchEntry, PullRequest } from '../types.js';
import {
  searchSymbols,
  getHotspots,
  getUnusedExports,
  getFileDependencies,
  getCallTree,
  getImpact,
  findSymbolByName,
} from '../code-intel/queries.js';
import { hybridSearch } from '../code-intel/search.js';
import { getStoredCommunities } from '../code-intel/community.js';
import { detectProcesses } from '../code-intel/processes.js';
import { detectFramework } from '../code-intel/framework.js';
import { detectChangedSymbols } from '../code-intel/change-detector.js';
import { previewRename, applyRename } from '../code-intel/rename.js';
import { shapeCheck, apiImpact } from '../code-intel/shape-check.js';
import { runGraphQuery, graphQuerySchema } from '../code-intel/graph-query.js';
import { getTestImpact, getCoverageStats } from '../code-intel/test-coverage.js';
import {
  DESTRUCTIVE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
  registerTool,
} from './tool-contract.js';

interface Suggestion {
  priority: number;
  label: string;
  kind: 'conflict' | 'rebase' | 'overlap' | 'info';
  message?: string;
  severity?: string;
  otherAuthor?: string;
  otherPr?: number;
  otherBranch?: string;
  files?: string[];
  daysSinceCommit?: number;
  baseBranch?: string;
}

interface WhoIsOnPayload {
  entries: Array<FileTouchEntry & { pr_title: string; pr_state: string }>;
  file: string;
}

interface MyContextPayload {
  branch: string | undefined;
  my_pr: PullRequest | null;
  my_files: Array<{ file_path: string; additions: number; deletions: number }>;
  conflicts: Array<{
    severity: string;
    branch_a: string;
    branch_b: string;
    author_a: string;
    author_b: string;
    shared_files: string;
  }>;
  file_owners: Record<
    string,
    Array<{ author_login: string; pr_count: number; total_lines: number }>
  >;
  sync_complete: boolean;
  data_age_seconds: number | null;
}

interface BlastRadiusPayload {
  pr: PullRequest | null;
  files: Array<{ file_path: string; additions: number; deletions: number }>;
  overlapping_prs: Array<{
    pr_number: number;
    author_login: string;
    file_path: string;
    head_branch: string;
    title: string;
    is_stale: number;
  }>;
  conflicts: Array<{
    severity: string;
    branch_a: string;
    branch_b: string;
    author_a: string;
    author_b: string;
    reasons: string;
  }>;
}

interface CatchupPayload {
  merged_prs: Array<{
    pr_number: number;
    author_login: string;
    merged_at: number;
    files: string[];
  }>;
  since: number;
  checkpoint: { last_active_at: number; last_seen_merged_at: number | null } | null;
}

interface StatusPayload {
  sync_complete: boolean;
  last_sync_at: number | null;
  data_age_seconds: number | null;
  rate_limit: { remaining: number; reset_at: number } | null;
  uptime_seconds: number;
  poll_interval_seconds?: number;
  consecutive_failures?: number;
  db_path: string;
  version: string;
  has_github_token?: boolean;
}

interface AtlasGraphPayload {
  nodes: Array<{
    id: string;
    dir: string;
    active_prs: number;
    authors: string[];
    churn: number;
    conflict_severity: string | null;
    ownership: Array<{ author: string; weight: number }>;
  }>;
  edges: Array<{
    source: string;
    target: string;
    type: string;
    weight: number;
    severity?: string;
    reasons?: string[];
  }>;
  clusters: Array<{ id: string; node_count: number; has_conflict: boolean }>;
  meta: { total_files: number; total_prs: number; total_conflicts: number };
}

type PathShortener = (filePath: string) => string;

function identityPath(filePath: string): string {
  return filePath;
}

function rateResetMinutes(resetAt: number): number {
  return Math.max(0, Math.floor((resetAt - Math.floor(Date.now() / 1000)) / 60));
}

function shortenerForPaths(brief: boolean, paths: string[]): PathShortener {
  return brief ? makePathShortener(paths) : identityPath;
}

function buildSuggestions(
  repo: string,
  branch?: string,
): Suggestion[] {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const suggestions: Suggestion[] = [];
  const allPRs = getPullRequests(db, repo, 'open').filter((pr) => !pr.is_stale);

  if (branch) {
    const myPr = allPRs.find((pr) => pr.head_branch === branch);
    const conflicts = getOpenConflicts(db, repo).filter(
      (conflict) => conflict.branch_a === branch || conflict.branch_b === branch,
    );

    for (const conflict of conflicts) {
      suggestions.push({
        priority:
          conflict.severity === 'critical'
            ? 1
            : conflict.severity === 'high'
              ? 2
              : 3,
        label:
          conflict.severity === 'critical' || conflict.severity === 'high'
            ? 'URGENT'
            : 'REVIEW',
        kind: 'conflict',
        severity: conflict.severity,
        otherAuthor:
          conflict.branch_a === branch ? conflict.author_b : conflict.author_a,
        otherPr:
          conflict.branch_a === branch ? conflict.pr_number_b : conflict.pr_number_a,
        otherBranch:
          conflict.branch_a === branch ? conflict.branch_b : conflict.branch_a,
        files: conflict.shared_files,
      });
    }

    if (myPr?.last_commit_at) {
      const daysSinceCommit = Math.floor((now - myPr.last_commit_at) / 86400);
      if (daysSinceCommit > 7) {
        suggestions.push({
          priority: 4,
          label: 'REBASE',
          kind: 'rebase',
          daysSinceCommit,
          baseBranch: myPr.base_branch,
        });
      }
    }

    const myFiles = new Set(
      getFileTouchesForBranch(db, repo, branch).map((entry) => entry.file_path),
    );

    if (myFiles.size > 0) {
      const overlapping = allPRs.filter(
        (pr) =>
          pr.head_branch !== branch &&
          getFileTouchesForBranch(db, repo, pr.head_branch).some((entry) =>
            myFiles.has(entry.file_path),
          ),
      );

      for (const pr of overlapping.slice(0, 3)) {
        const alreadyConflict = conflicts.some(
          (conflict) =>
            conflict.pr_number_a === pr.pr_number || conflict.pr_number_b === pr.pr_number,
        );

        if (!alreadyConflict) {
          suggestions.push({
            priority: 5,
            label: 'FYI',
            kind: 'overlap',
            otherAuthor: pr.author_login,
            otherPr: pr.pr_number,
            otherBranch: pr.head_branch,
          });
        }
      }
    }
  } else {
    const allConflicts = getOpenConflicts(getDb(), repo);
    if (allConflicts.length > 0) {
      suggestions.push({
        priority: 1,
        label: 'INFO',
        kind: 'info',
        message: `${allConflicts.length} active conflicts`,
      });
    }
    if (allPRs.length > 0) {
      suggestions.push({
        priority: 10,
        label: 'INFO',
        kind: 'info',
        message: `${allPRs.length} open PRs`,
      });
    }
  }

  suggestions.sort((a, b) => a.priority - b.priority);
  return suggestions;
}

function formatSuggestion(
  suggestion: Suggestion,
  shorten: PathShortener,
): string {
  switch (suggestion.kind) {
    case 'conflict': {
      const files = suggestion.files ?? [];
      const shown = files.slice(0, 3).map(shorten).join(', ');
      const more = files.length > 3 ? `+${files.length - 3} more` : undefined;
      return compact(
        suggestion.label,
        suggestion.severity,
        suggestion.otherAuthor ? `@${suggestion.otherAuthor}` : undefined,
        suggestion.otherPr ? `PR #${suggestion.otherPr}` : undefined,
        suggestion.otherBranch,
        shown,
        more,
      );
    }
    case 'rebase':
      return compact(
        suggestion.label,
        suggestion.daysSinceCommit !== undefined
          ? `${suggestion.daysSinceCommit}d stale`
          : undefined,
        suggestion.baseBranch ? `base ${suggestion.baseBranch}` : undefined,
      );
    case 'overlap':
      return compact(
        suggestion.label,
        suggestion.otherPr ? `PR #${suggestion.otherPr}` : undefined,
        suggestion.otherAuthor ? `@${suggestion.otherAuthor}` : undefined,
        suggestion.otherBranch,
      );
    case 'info':
    default:
      return compact(suggestion.label, suggestion.message);
  }
}

function flattenTree(root: NonNullable<ReturnType<typeof getCallTree>>) {
  const nodes: Array<{
    id: string;
    name: string;
    kind: string;
    file_path: string;
    depth: number;
  }> = [];

  function walk(node: typeof root, depth: number): void {
    for (const child of node.children) {
      nodes.push({
        id: child.id,
        name: child.name,
        kind: child.kind,
        file_path: child.file_path,
        depth,
      });
      walk(child, depth + 1);
    }
  }

  walk(root, 1);
  return nodes;
}

function summarizeOverlapFiles(
  files: string[],
  shorten: PathShortener,
  max = 3,
): string {
  const shown = files.slice(0, max).map(shorten).join(', ');
  return files.length > max ? compact(shown, `+${files.length - max} more`) : shown;
}

function createBudgetWriter(budget: number) {
  const maxChars = Math.max(120, budget * 4);
  const lines: string[] = [];
  let usedChars = 0;

  return {
    lines,
    push(line: string, force = false): boolean {
      const cost = line.length + (lines.length > 0 ? 1 : 0);
      if (!force && usedChars + cost > maxChars) return false;
      lines.push(line);
      usedChars += cost;
      return true;
    },
    text(): string {
      return lines.join('\n');
    },
    usedTokens(): number {
      return estimateTokens(lines.join('\n'));
    },
  };
}

function addBudgetedSection<T>(
  writer: ReturnType<typeof createBudgetWriter>,
  prefix: string,
  items: T[],
  maxItems: number,
  render: (item: T) => string,
): number {
  let count = 0;
  for (const item of items.slice(0, maxItems)) {
    if (!writer.push(compact(prefix, render(item)))) break;
    count += 1;
  }
  if (items.length > count) {
    writer.push(compact(prefix, `+${items.length - count} more`));
  }
  return count;
}

/**
 * Registers team + code-intel MCP tools.
 */
export function registerAdditionalTools(server: McpServer): void {
  registerTool(
    server,
    'context',
    'Budgeted coding context for this repo or branch.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z.string().optional().describe('Current branch'),
      task: z.string().optional().describe('Planned task for relevant context'),
      budget: budgetParam.default(500),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, branch, task, budget, brief, max_items, format }) => {
      const db = getDb();
      const maxItems = resolveMaxItems(max_items, brief, 5, 10);
      const status = await sendToDaemon<StatusPayload>('get_status', {});
      const myContext = await sendToDaemon<MyContextPayload>('get_my_context', {
        repo,
        branch,
      });
      const suggestions = buildSuggestions(repo, branch);
      const hotspots = getHotspots(db, repo, maxItems);
      const relevant = task ? await hybridSearch(db, repo, task, maxItems) : [];
      const conflicts = branch
        ? myContext.conflicts
        : getOpenConflicts(db, repo).map((conflict) => ({
            severity: conflict.severity,
            branch_a: conflict.branch_a,
            branch_b: conflict.branch_b,
            author_a: conflict.author_a,
            author_b: conflict.author_b,
            shared_files: JSON.stringify(conflict.shared_files),
          }));
      const includeCommunities = budget >= 350;
      const communities = includeCommunities
        ? getStoredCommunities(db, repo, maxItems).communities
        : [];
      const filePaths = [
        ...myContext.my_files.map((file) => file.file_path),
        ...hotspots.map((hotspot) => hotspot.file_path),
        ...relevant.map((result) => result.file_path),
      ];
      const shorten = shortenerForPaths(brief, filePaths);
      const writer = createBudgetWriter(budget);

      const pr = myContext.my_pr;
      const summary = compact(
        `repo ${repo}`,
        branch ? `branch ${branch}` : 'repo-wide',
        `budget ${budget}`,
        status.sync_complete ? 'sync ok' : 'syncing',
        status.data_age_seconds !== null
          ? `${Math.floor(status.data_age_seconds / 60)}m old`
          : 'unsynced',
      );
      writer.push(summary, true);

      if (pr) {
        writer.push(
          compact(
            'pr',
            `#${pr.pr_number}`,
            pr.title,
            pr.head_branch,
            pr.is_draft ? 'draft' : undefined,
            pr.review_decision ?? undefined,
            pr.ci_status ? `CI ${pr.ci_status}` : undefined,
          ),
        );
      }

      addBudgetedSection(writer, 'conflict', conflicts, maxItems, (conflict) => {
        const files = safeStringArray(conflict.shared_files);
        const otherBranch = branch && conflict.branch_a === branch ? conflict.branch_b : conflict.branch_a;
        const otherAuthor = branch && conflict.branch_a === branch ? conflict.author_b : conflict.author_a;
        return compact(
          conflict.severity,
          otherAuthor ? `@${otherAuthor}` : undefined,
          otherBranch,
          summarizeOverlapFiles(files, shorten, 2),
        );
      });

      addBudgetedSection(writer, 'file', myContext.my_files, maxItems, (file) => {
        const owners = myContext.file_owners[file.file_path];
        return compact(
          shorten(file.file_path),
          changeDelta(file.additions, file.deletions),
          owners?.[0] ? `owner @${owners[0].author_login}` : undefined,
        );
      });

      addBudgetedSection(writer, 'suggest', suggestions, maxItems, (suggestion) =>
        formatSuggestion(suggestion, shorten),
      );

      if (task) {
        addBudgetedSection(writer, 'task', relevant, maxItems, (result) =>
          fmtSym(
            result.name,
            result.kind,
            result.file_path,
            result.start_line,
            compact(
              result.is_exported ? 'exp' : undefined,
              `${result.caller_count} callers`,
            ),
            shorten,
          ),
        );
      }

      addBudgetedSection(writer, 'hotspot', hotspots, maxItems, (hotspot) =>
        fmtSym(
          hotspot.name,
          hotspot.kind,
          hotspot.file_path,
          hotspot.start_line,
          compact(
            `${hotspot.caller_count} callers`,
            `${hotspot.callee_count} calls`,
            `${hotspot.lines} lines`,
          ),
          shorten,
        ),
      );

      addBudgetedSection(writer, 'community', communities, maxItems, (community) => {
        const members = community.members.slice(0, 4).map((id) => id.split(':').pop() ?? id);
        return compact(
          community.label,
          `${community.symbolCount} syms`,
          `${Math.round(community.cohesion * 100)}% cohesion`,
          members.join(', '),
          community.members.length > 4 ? `+${community.members.length - 4} more` : undefined,
        );
      });

      if (!myContext.sync_complete) {
        writer.push('note | sync in progress');
      }

      const text = writer.text() || 'repo context unavailable';
      const data = {
        repo,
        branch: branch ?? null,
        task: task ?? null,
        budget,
        estimated_tokens: writer.usedTokens(),
        sync_complete: myContext.sync_complete,
        data_age_seconds: myContext.data_age_seconds,
        status,
        my_context: myContext,
        suggestions,
        task_results: relevant,
        hotspots,
        communities,
      };
      return toolResult(format, data, text);
    },
  );

  registerTool(
    server,
    'who_is_on',
    'Who is editing this file? Returns devs with open PRs touching it.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      file: z.string().describe('File path relative to repo root'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, file, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief);
      const result = await sendToDaemon<WhoIsOnPayload>('who_is_on', { repo, file });
      const shorten = shortenerForPaths(
        brief,
        result.entries.map((entry) => entry.file_path),
      );
      const text =
        result.entries.length === 0
          ? compact('none', shorten(file), '0 open PRs')
          : truncList(result.entries, maxItems, (entry) =>
              compact(
                `@${entry.author_login}`,
                entry.branch,
                `PR #${entry.pr_number}`,
                entry.pr_title,
                changeDelta(entry.additions, entry.deletions),
                shorten(entry.file_path),
              ),
            ).join('\n');

      return toolResult(
        format,
        {
          repo,
          file,
          total: result.entries.length,
          items: result.entries,
        },
        text,
      );
    },
  );

  registerTool(
    server,
    'suggestions',
    'What should I sync before coding on this repo or branch?',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z.string().optional().describe('Current branch'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, branch, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief);
      const suggestions = buildSuggestions(repo, branch);
      const text =
        suggestions.length === 0
          ? compact(branch ? `branch ${branch}` : repo, 'ok', 'no sync issues')
          : truncList(suggestions, maxItems, (suggestion) =>
              formatSuggestion(suggestion, shortPath),
            ).join('\n');

      return toolResult(
        format,
        {
          repo,
          branch: branch ?? null,
          total: suggestions.length,
          items: suggestions,
        },
        text,
      );
    },
  );

  registerTool(
    server,
    'my_context',
    'Branch context: PR, touched files, conflicts, and likely file owners.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z.string().optional().describe('Current branch'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, branch, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief, 5, 10);
      const result = await sendToDaemon<MyContextPayload>('get_my_context', { repo, branch });
      const filePaths = result.my_files.map((file) => file.file_path);
      const shorten = shortenerForPaths(brief, filePaths);
      const lines: string[] = [];

      if (result.my_pr) {
        lines.push(
          compact(
            `branch ${result.branch ?? result.my_pr.head_branch}`,
            `PR #${result.my_pr.pr_number}`,
            result.my_pr.title,
            result.my_pr.is_draft ? 'draft' : undefined,
            result.my_pr.review_decision ?? undefined,
            result.my_pr.ci_status ? `CI ${result.my_pr.ci_status}` : undefined,
          ),
        );
      } else if (result.branch) {
        lines.push(compact(`branch ${result.branch}`, 'no open PR'));
      }

      lines.push(
        ...result.my_files.slice(0, maxItems).map((file) => {
          const owners = result.file_owners[file.file_path];
          return compact(
            'file',
            shorten(file.file_path),
            changeDelta(file.additions, file.deletions),
            owners?.[0] ? `owner @${owners[0].author_login}` : undefined,
          );
        }),
      );
      if (result.my_files.length > maxItems) {
        lines.push(`file | +${result.my_files.length - maxItems} more`);
      }

      lines.push(
        ...result.conflicts.slice(0, maxItems).map((conflict) => {
          const files = safeStringArray(conflict.shared_files);
          const other =
            conflict.branch_a === result.branch
              ? compact(`@${conflict.author_b}`, conflict.branch_b)
              : compact(`@${conflict.author_a}`, conflict.branch_a);
          return compact(
            'conflict',
            conflict.severity,
            other,
            summarizeOverlapFiles(files, shorten, 2),
          );
        }),
      );
      if (result.conflicts.length > maxItems) {
        lines.push(`conflict | +${result.conflicts.length - maxItems} more`);
      }

      if (result.my_files.length > 0 && result.conflicts.length === 0) {
        lines.push('conflict | none');
      }

      if (!result.sync_complete) {
        lines.push('note | sync in progress');
      }

      return toolResult(
        format,
        {
          repo,
          ...result,
        },
        lines.join('\n') || 'no branch context available',
      );
    },
  );

  registerTool(
    server,
    'blast_radius',
    'PR blast radius: files, overlap, and active conflicts.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pr_number: z.number().describe('PR number'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, pr_number, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief, 5, 10);
      const result = await sendToDaemon<BlastRadiusPayload>('get_blast_radius', {
        repo,
        pr_number,
      });

      if (!result.pr) {
        return toolResult(
          format,
          { repo, pr_number, found: false },
          compact(`PR #${pr_number}`, 'not in cache'),
        );
      }

      const overlapByPr = new Map<
        number,
        {
          author_login: string;
          head_branch: string;
          title: string;
          files: string[];
          is_stale: number;
        }
      >();

      for (const overlap of result.overlapping_prs) {
        if (!overlapByPr.has(overlap.pr_number)) {
          overlapByPr.set(overlap.pr_number, {
            author_login: overlap.author_login,
            head_branch: overlap.head_branch,
            title: overlap.title,
            files: [],
            is_stale: overlap.is_stale,
          });
        }
        overlapByPr.get(overlap.pr_number)?.files.push(overlap.file_path);
      }

      const overlapItems = [...overlapByPr.entries()].map(([number, info]) => ({
        pr_number: number,
        ...info,
      }));
      const shorten = shortenerForPaths(
        brief,
        result.files.map((file) => file.file_path),
      );
      const lines = [
        compact(
          `PR #${result.pr.pr_number}`,
          result.pr.title,
          `@${result.pr.author_login}`,
          result.pr.head_branch,
          result.pr.is_draft ? 'draft' : undefined,
          `${result.files.length} files`,
        ),
        ...result.files.slice(0, maxItems).map((file) =>
          compact('file', shorten(file.file_path), changeDelta(file.additions, file.deletions)),
        ),
      ];

      if (result.files.length > maxItems) {
        lines.push(`file | +${result.files.length - maxItems} more`);
      }

      lines.push(
        ...overlapItems.slice(0, maxItems).map((overlap) =>
          compact(
            'overlap',
            `PR #${overlap.pr_number}`,
            `@${overlap.author_login}`,
            overlap.head_branch,
            overlap.is_stale ? 'stale' : undefined,
            summarizeOverlapFiles(overlap.files, shorten),
          ),
        ),
      );
      if (overlapItems.length === 0) lines.push('overlap | none');
      if (overlapItems.length > maxItems) {
        lines.push(`overlap | +${overlapItems.length - maxItems} more`);
      }

      lines.push(
        ...result.conflicts.slice(0, maxItems).map((conflict) =>
          compact(
            'conflict',
            conflict.severity,
            `${conflict.branch_a} <-> ${conflict.branch_b}`,
            safeStringArray(conflict.reasons).slice(0, 2).join('; '),
          ),
        ),
      );
      if (result.conflicts.length > maxItems) {
        lines.push(`conflict | +${result.conflicts.length - maxItems} more`);
      }

      return toolResult(
        format,
        {
          repo,
          pr_number,
          ...result,
          overlaps: overlapItems,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'catchup',
    'Merged PRs since your last session or chosen time window.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      since_hours: z.number().optional().describe('How many hours back to look'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, since_hours, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief);
      const since = since_hours
        ? Math.floor(Date.now() / 1000) - since_hours * 3600
        : undefined;
      const result = await sendToDaemon<CatchupPayload>('get_catchup', { repo, since });
      const shorten = shortenerForPaths(
        brief,
        result.merged_prs.flatMap((pr) => pr.files),
      );
      const text =
        result.merged_prs.length === 0
          ? compact('catchup', isoDate(result.since), '0 merged PRs')
          : [
              compact('catchup', isoDate(result.since), `${result.merged_prs.length} merged PRs`),
              ...result.merged_prs.slice(0, maxItems).map((pr) =>
                compact(
                  `PR #${pr.pr_number}`,
                  `@${pr.author_login}`,
                  isoDate(pr.merged_at),
                  summarizeOverlapFiles(pr.files, shorten, 4),
                ),
              ),
              ...(result.merged_prs.length > maxItems
                ? [`+${result.merged_prs.length - maxItems} more`]
                : []),
            ].join('\n');

      return toolResult(
        format,
        {
          repo,
          since: result.since,
          total: result.merged_prs.length,
          items: result.merged_prs,
          checkpoint: result.checkpoint,
        },
        text,
      );
    },
  );

  registerTool(
    server,
    'status',
    'Daemon health, sync freshness, rate limit, and database path.',
    {
      brief: briefParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ brief, format }) => {
      try {
        const result = await sendToDaemon<StatusPayload>('get_status', {});
        const lines = [
          compact(
            'daemon running',
            `${Math.floor(result.uptime_seconds / 60)}m uptime`,
            `v${result.version}`,
            result.sync_complete ? 'sync complete' : 'syncing',
            result.data_age_seconds !== null
              ? `${Math.floor(result.data_age_seconds / 60)}m old`
              : 'never synced',
          ),
          compact(
            'github',
            result.rate_limit ? `${result.rate_limit.remaining} remain` : 'unknown',
            result.rate_limit ? `reset ${rateResetMinutes(result.rate_limit.reset_at)}m` : undefined,
            result.has_github_token ? 'token yes' : 'token no',
          ),
          compact(
            'runtime',
            result.poll_interval_seconds
              ? `poll ${result.poll_interval_seconds}s`
              : undefined,
            result.consecutive_failures !== undefined
              ? `${result.consecutive_failures} fails`
              : undefined,
            brief ? shortPath(result.db_path) : result.db_path,
          ),
        ];

        return toolResult(format, result as unknown as Record<string, unknown>, lines.join('\n'));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return toolResult(
          format,
          { daemon: 'down', error: message },
          compact('daemon down', message, 'run devsync daemon start'),
        );
      }
    },
  );

  registerTool(
    server,
    'atlas_query',
    'Query co-change neighborhoods, blast areas, paths, or clusters.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      query_type: z
        .enum(['neighborhood', 'blast', 'path', 'cluster'])
        .describe('Neighborhood, blast, path, or cluster'),
      target: z.string().describe('Primary file, PR number, or directory'),
      target_b: z.string().optional().describe('Second file for path query'),
      depth: z.number().optional().describe('Max hops'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, query_type, target, target_b, depth, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief);
      const graph = await sendToDaemon<AtlasGraphPayload>('get_atlas_graph', {
        repo,
        focus: target,
        depth: depth ?? 3,
      });
      const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
      const shorten = shortenerForPaths(brief, graph.nodes.map((node) => node.id));
      const adj = new Map<string, Set<string>>();

      for (const edge of graph.edges) {
        if (edge.type !== 'co-change') continue;
        if (!adj.has(edge.source)) adj.set(edge.source, new Set());
        if (!adj.has(edge.target)) adj.set(edge.target, new Set());
        adj.get(edge.source)?.add(edge.target);
        adj.get(edge.target)?.add(edge.source);
      }

      const formatNode = (id: string, prefix?: string) => {
        const node = nodeMap.get(id);
        if (!node) return compact(prefix, shorten(id));
        return compact(
          prefix,
          shorten(node.id),
          `${node.active_prs} PRs`,
          node.ownership[0] ? `owner @${node.ownership[0].author}` : undefined,
          node.conflict_severity ?? undefined,
        );
      };

      const lines = [
        compact(
          query_type,
          target,
          query_type === 'path' && target_b ? `to ${target_b}` : undefined,
          `${graph.meta.total_files} files`,
          `${graph.meta.total_conflicts} conflicts`,
        ),
      ];

      if (query_type === 'neighborhood') {
        const visited = new Set<string>([target]);
        let frontier = [target];
        const items: Array<{ hop: number; id: string }> = [];

        for (let hop = 1; hop <= (depth ?? 2) && frontier.length > 0; hop += 1) {
          const next: string[] = [];
          for (const node of frontier) {
            for (const neighbor of adj.get(node) ?? []) {
              if (!visited.has(neighbor)) {
                visited.add(neighbor);
                next.push(neighbor);
                items.push({ hop, id: neighbor });
              }
            }
          }
          frontier = next;
        }

        lines.push(
          ...items.slice(0, maxItems).map((item) => formatNode(item.id, `h${item.hop}`)),
        );
        if (items.length > maxItems) lines.push(`+${items.length - maxItems} more`);
        if (items.length === 0) lines.push('none');
      } else if (query_type === 'blast') {
        const sorted = [...graph.nodes].sort((a, b) => b.churn - a.churn);
        lines.push(...sorted.slice(0, maxItems).map((node) => formatNode(node.id, 'file')));
        if (sorted.length > maxItems) lines.push(`+${sorted.length - maxItems} more`);
      } else if (query_type === 'path') {
        if (!target_b) {
          return toolResult(
            format,
            { repo, query_type, target, error: 'target_b required' },
            'path | target_b required',
          );
        }

        const parent = new Map<string, string>();
        const seen = new Set<string>([target]);
        const queue = [target];
        let found = false;

        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current === target_b) {
            found = true;
            break;
          }
          for (const neighbor of adj.get(current) ?? []) {
            if (!seen.has(neighbor)) {
              seen.add(neighbor);
              parent.set(neighbor, current);
              queue.push(neighbor);
            }
          }
        }

        if (!found) {
          lines.push('none');
        } else {
          const path = [target_b];
          let cursor = target_b;
          while (parent.has(cursor)) {
            cursor = parent.get(cursor)!;
            path.unshift(cursor);
          }
          const chain = path.slice(0, maxItems).map(shorten).join(' -> ');
          lines.push(compact('chain', chain));
          if (path.length > maxItems) lines.push(`+${path.length - maxItems} more`);
        }
      } else {
        const clusterNodes = graph.nodes.filter(
          (node) => node.dir === target || node.id.startsWith(target),
        );
        const sorted = [...clusterNodes].sort((a, b) => b.active_prs - a.active_prs);
        lines.push(...sorted.slice(0, maxItems).map((node) => formatNode(node.id, 'file')));
        if (sorted.length > maxItems) lines.push(`+${sorted.length - maxItems} more`);
        if (sorted.length === 0) lines.push('none');
      }

      return toolResult(
        format,
        {
          repo,
          query_type,
          target,
          target_b: target_b ?? null,
          depth: depth ?? 3,
          graph,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'impact',
    'Symbol blast radius upstream or downstream across call edges.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      symbol: z.string().describe('Symbol name'),
      file: z.string().optional().describe('Disambiguating file path'),
      direction: z.enum(['upstream', 'downstream']).optional().describe('Traversal direction'),
      depth: z.number().optional().describe('Max hops'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, symbol, file, direction, depth, brief, max_items, format }) => {
      const symbolId = findSymbolByName(getDb(), repo, symbol, file);
      if (!symbolId) {
        return toolResult(
          format,
          { repo, symbol, file: file ?? null, found: false },
          compact(symbol, 'not found'),
        );
      }

      const result = getImpact(getDb(), repo, symbolId, direction ?? 'upstream', depth ?? 3);
      const allPaths = Object.values(result.byDepth).flat().map((item) => item.filePath);
      const shorten = shortenerForPaths(brief, allPaths);
      const maxItems = resolveMaxItems(max_items, brief);
      const lines = [
        compact(
          result.symbolName,
          result.direction,
          `risk ${result.risk}`,
          `${result.directCount} direct`,
          `${result.totalCount} total`,
        ),
      ];

      for (const [hop, items] of Object.entries(result.byDepth)) {
        lines.push(
          ...items.slice(0, maxItems).map((item) =>
            compact(`h${hop}`, fmtSym(item.name, item.kind, item.filePath, item.startLine, undefined, shorten)),
          ),
        );
        if (items.length > maxItems) {
          lines.push(compact(`h${hop}`, `+${items.length - maxItems} more`));
        }
      }

      return toolResult(
        format,
        {
          repo,
          symbol,
          file: file ?? null,
          result,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'trace',
    'Trace a call tree with compact depth-aware lines.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      symbol: z.string().describe('Function name'),
      file: z.string().optional().describe('Disambiguating file path'),
      depth: z.number().optional().describe('Max depth'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, symbol, file, depth, brief, max_items, format }) => {
      const symbolId = findSymbolByName(getDb(), repo, symbol, file);
      if (!symbolId) {
        return toolResult(
          format,
          { repo, symbol, file: file ?? null, found: false },
          compact(symbol, 'not found'),
        );
      }

      const tree = getCallTree(getDb(), repo, symbolId, depth ?? 4);
      if (!tree) {
        return toolResult(
          format,
          { repo, symbol, file: file ?? null, found: false },
          compact(symbol, 'trace unavailable'),
        );
      }

      const nodes = flattenTree(tree);
      const shorten = shortenerForPaths(brief, [tree.file_path, ...nodes.map((node) => node.file_path)]);
      const maxItems = resolveMaxItems(max_items, brief);
      const lines = [
        compact('root', `${tree.name} (${tree.kind})`, shorten(tree.file_path)),
        ...nodes.slice(0, maxItems).map((node) =>
          compact(
            `d${node.depth}`,
            `${node.name} (${node.kind})`,
            shorten(node.file_path),
          ),
        ),
      ];
      if (nodes.length > maxItems) lines.push(`+${nodes.length - maxItems} more`);

      return toolResult(
        format,
        {
          repo,
          symbol,
          file: file ?? null,
          tree,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'find',
    'Find symbols by name with callers and file locations.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      query: z.string().describe('Search query'),
      limit: z.number().optional().describe('Legacy limit parameter'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, query, limit, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items ?? limit, brief);
      const results = searchSymbols(getDb(), repo, query, maxItems);
      const shorten = shortenerForPaths(brief, results.map((result) => result.file_path));
      const text =
        results.length === 0
          ? compact(query, '0 matches')
          : [
              compact('find', query, `${results.length} results`),
              ...results.map((result) =>
                fmtSym(
                  result.name,
                  result.kind,
                  result.file_path,
                  result.start_line,
                  compact(
                    result.is_exported ? 'exp' : undefined,
                    `${result.caller_count} callers`,
                  ),
                  shorten,
                ),
              ),
            ].join('\n');

      return toolResult(
        format,
        {
          repo,
          query,
          total: results.length,
          items: results,
        },
        text,
      );
    },
  );

  registerTool(
    server,
    'hotspots',
    'Most connected symbols by callers, callees, and total reach.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z.number().optional().describe('Legacy limit parameter'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, limit, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items ?? limit, brief);
      const hotspots = getHotspots(getDb(), repo, maxItems);
      const shorten = shortenerForPaths(brief, hotspots.map((hotspot) => hotspot.file_path));
      const lines = [
        compact('hotspots', `${hotspots.length} items`),
        ...hotspots.map((hotspot, index) =>
          compact(
            `#${index + 1}`,
            fmtSym(
              hotspot.name,
              hotspot.kind,
              hotspot.file_path,
              hotspot.start_line,
              compact(
                `${hotspot.caller_count} callers`,
                `${hotspot.callee_count} calls`,
                `${hotspot.lines} lines`,
              ),
              shorten,
            ),
          ),
        ),
      ];

      return toolResult(
        format,
        {
          repo,
          total: hotspots.length,
          items: hotspots,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'unused',
    'Unused exported symbols that look safe to delete.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, brief, max_items, format }) => {
      const unused = getUnusedExports(getDb(), repo);
      const maxItems = resolveMaxItems(max_items, brief);
      const shorten = shortenerForPaths(brief, unused.map((item) => item.file_path));
      const text =
        unused.length === 0
          ? 'unused | none'
          : [
              compact('unused', `${unused.length} exports`),
              ...unused.slice(0, maxItems).map((item) =>
                fmtSym(item.name, item.kind, item.file_path, item.start_line, undefined, shorten),
              ),
              ...(unused.length > maxItems ? [`+${unused.length - maxItems} more`] : []),
            ].join('\n');

      return toolResult(
        format,
        {
          repo,
          total: unused.length,
          items: unused,
        },
        text,
      );
    },
  );

  registerTool(
    server,
    'deps',
    'Imports and reverse imports for a file.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      file: z.string().describe('File path relative to repo root'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, file, brief, max_items, format }) => {
      const deps = getFileDependencies(getDb(), repo, file);
      const maxItems = resolveMaxItems(max_items, brief);
      const shorten = shortenerForPaths(
        brief,
        [file, ...deps.imports.map((item) => item.path), ...deps.imported_by.map((item) => item.path)],
      );
      const lines = [
        compact('deps', shorten(file), `${deps.imports.length} imports`, `${deps.imported_by.length} importers`),
        ...deps.imports.slice(0, maxItems).map((dep) =>
          compact('import', shorten(dep.path), `${dep.symbol_count} syms`),
        ),
        ...(deps.imports.length > maxItems ? [`import | +${deps.imports.length - maxItems} more`] : []),
        ...deps.imported_by.slice(0, maxItems).map((dep) =>
          compact('imported_by', shorten(dep.path), `${dep.symbol_count} syms`),
        ),
        ...(deps.imported_by.length > maxItems
          ? [`imported_by | +${deps.imported_by.length - maxItems} more`]
          : []),
      ];

      if (deps.imports.length === 0 && deps.imported_by.length === 0) {
        lines.push('none');
      }

      return toolResult(
        format,
        {
          repo,
          file,
          ...deps,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'communities',
    'Functional code communities with size and cohesion.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items, brief);
      const result = getStoredCommunities(getDb(), repo, maxItems);
      const lines = [
        compact(
          'communities',
          `${result.total} clusters`,
          `mod ${result.modularity.toFixed(3)}`,
        ),
        ...result.communities.map((community) =>
          compact(
            community.label,
            `${community.symbolCount} syms`,
            `${Math.round(community.cohesion * 100)}% cohesion`,
            community.members
              .slice(0, 4)
              .map((member) => member.split(':').pop() ?? member)
              .join(', '),
            community.members.length > 4 ? `+${community.members.length - 4} more` : undefined,
          ),
        ),
        ...(result.total > maxItems
          ? [`+${result.total - maxItems} more`]
          : []),
      ];

      return toolResult(
        format,
        {
          repo,
          modularity: result.modularity,
          total: result.total,
          communities: result.communities,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'flows',
    'Execution flows from entry points through call chains.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, brief, max_items, format }) => {
      const result = detectProcesses(getDb(), repo);
      const maxItems = resolveMaxItems(max_items, brief);
      const shorten = shortenerForPaths(
        brief,
        result.processes.flatMap((flow) => flow.trace.map((step) => step.filePath)),
      );
      const lines = [
        compact(
          'flows',
          `${result.stats.totalProcesses} flows`,
          `${result.stats.entryPointCount} entries`,
          `avg ${result.stats.avgStepCount}`,
        ),
        ...result.processes.slice(0, maxItems).map((flow) =>
          compact(
            flow.label,
            `${flow.stepCount} steps`,
            flow.trace
              .slice(0, 5)
              .map((step) => `${step.name}@${shorten(step.filePath)}`)
              .join(' > '),
            flow.trace.length > 5 ? `+${flow.trace.length - 5} more` : undefined,
          ),
        ),
        ...(result.processes.length > maxItems
          ? [`+${result.processes.length - maxItems} more`]
          : []),
      ];

      return toolResult(
        format,
        {
          repo,
          stats: result.stats,
          total: result.processes.length,
          items: result.processes,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'routes',
    'Detected routes with framework, method, path, and handler.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, brief, max_items, format }) => {
      const result = detectFramework(getDb(), repo, process.cwd());
      const maxItems = resolveMaxItems(max_items, brief);
      const shorten = shortenerForPaths(brief, result.routes.map((route) => route.filePath));
      const lines = [
        compact('framework', result.framework ?? 'unknown', `${result.routes.length} routes`),
        ...result.routes.slice(0, maxItems).map((route) =>
          compact(
            route.method,
            route.path,
            fmtSym(route.handlerName, 'route', route.filePath, route.line, route.framework, shorten),
          ),
        ),
        ...(result.routes.length > maxItems ? [`+${result.routes.length - maxItems} more`] : []),
      ];

      return toolResult(
        format,
        {
          repo,
          framework: result.framework,
          hints: result.hints,
          total: result.routes.length,
          items: result.routes,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'changes',
    'Symbols overlapped by changed line ranges.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      hunks: z
        .array(
          z.object({
            filePath: z.string(),
            startLine: z.number(),
            endLine: z.number(),
          }),
        )
        .describe('Changed line ranges'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, hunks, brief, max_items, format }) => {
      const changed = detectChangedSymbols(getDb(), repo, hunks);
      const maxItems = resolveMaxItems(max_items, brief);
      const shorten = shortenerForPaths(brief, changed.map((item) => item.filePath));
      const lines = [
        compact('changes', `${changed.length} symbols`),
        ...changed.slice(0, maxItems).map((symbol) =>
          fmtSym(
            symbol.name,
            symbol.kind,
            symbol.filePath,
            symbol.startLine,
            `changed ${symbol.overlapStart}-${symbol.overlapEnd}/${symbol.startLine}-${symbol.endLine}`,
            shorten,
          ),
        ),
        ...(changed.length > maxItems ? [`+${changed.length - maxItems} more`] : []),
      ];

      return toolResult(
        format,
        {
          repo,
          hunks,
          total: changed.length,
          items: changed,
        },
        lines.join('\n'),
      );
    },
  );

  registerTool(
    server,
    'search',
    'Hybrid symbol search with BM25, semantic, and LIKE fusion.',
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      query: z.string().describe('Search query'),
      limit: z.number().optional().default(20).describe('Legacy limit parameter'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, query, limit, brief, max_items, format }) => {
      const maxItems = resolveMaxItems(max_items ?? limit, brief);
      const results = await hybridSearch(getDb(), repo, query, maxItems);
      const shorten = shortenerForPaths(brief, results.map((result) => result.file_path));
      const lines = [
        compact('search', query, `${results.length} results`),
        ...results.map((result) =>
          compact(
            result.rank,
            fmtSym(
              result.name,
              result.kind,
              result.file_path,
              result.start_line,
              compact(
                result.is_exported ? 'exp' : undefined,
                `${result.caller_count} callers`,
                result.score.toFixed(4),
              ),
              shorten,
            ),
          ),
        ),
      ];

      return toolResult(
        format,
        {
          repo,
          query,
          total: results.length,
          items: results,
        },
        lines.join('\n'),
      );
    },
  );

  // ─── Tool: rename ───────────────────────────────────────────────────────────
  registerTool(
    server,
    'rename',
    'Multi-file coordinated rename with graph + text confidence levels.',
    {
      repo: z.string().describe('Repo in owner/repo format'),
      old_name: z.string().describe('Current symbol name'),
      new_name: z.string().describe('New symbol name'),
      file: z.string().optional().describe('Disambiguate: file containing the symbol'),
      apply: z.boolean().optional().default(false).describe('Apply (true) or preview (false)'),
      min_confidence: z.enum(['graph', 'import', 'text']).optional().default('import').describe('Min confidence to apply'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    DESTRUCTIVE_TOOL_ANNOTATIONS,
    async ({ repo, old_name, new_name, file, apply, min_confidence, brief, max_items, format }) => {
      const db = getDb();
      const maxItems = resolveMaxItems(max_items, brief);
      const repoPath = process.cwd();
      const preview = previewRename(db, repo, repoPath, old_name, new_name, file);

      let appliedResult = null;
      if (apply) {
        appliedResult = applyRename(repoPath, preview, min_confidence);
      }

      const summary = compact(
        `${old_name}→${new_name}`,
        `${preview.locations.length} locs`,
        `${preview.files_affected} files`,
        `${preview.high_confidence_count} graph`,
        `${preview.low_confidence_count} text`,
        apply ? 'APPLIED' : 'preview',
      );

      const shorten = shortPath;
      const text = [
        summary,
        ...truncList(preview.locations, maxItems, (loc) =>
          compact(
            loc.confidence,
            shorten(loc.file_path) + ':' + loc.line,
            loc.reason,
            loc.text.slice(0, 60),
          ),
        ),
        appliedResult ? compact('result', `${appliedResult.files_updated} files`, `${appliedResult.locations_updated} locations`) : '',
      ].filter(Boolean).join('\n');

      return toolResult(format, { preview, applied: appliedResult }, text);
    },
  );

  // ─── Tool: shape_check ─────────────────────────────────────────────
  registerTool(
    server,
    'shape_check',
    'Check API route response shapes vs consumer property accesses.',
    {
      repo: z.string().describe('Repo in owner/repo format'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, brief, max_items, format }) => {
      const db = getDb();
      const maxItems = resolveMaxItems(max_items, brief, 5, 15);
      const repoPath = process.cwd();
      const results = shapeCheck(db, repo, repoPath);

      const allMismatches = results.flatMap(r =>
        r.mismatches.map(m => ({ ...m, route: r.route })),
      );

      const summary = compact(
        `${results.length} routes`,
        `${allMismatches.length} mismatches`,
      );

      const text = [
        summary,
        ...truncList(allMismatches, maxItems, (m) =>
          compact(
            'mismatch',
            `${m.route.method} ${m.route.path}`,
            `→ ${shortPath(m.consumer_file)}:${m.consumer_line}`,
            `.${m.accessed_field}`,
            m.reason,
          ),
        ),
      ].join('\n');

      return toolResult(format, { routes: results, total_mismatches: allMismatches.length }, text);
    },
  );

  // ─── Tool: api_impact ──────────────────────────────────────────────
  registerTool(
    server,
    'api_impact',
    'Pre-change impact report for an API route handler.',
    {
      repo: z.string().describe('Repo in owner/repo format'),
      path: z.string().describe('Route path, e.g. /api/users/:id'),
      method: z.string().optional().describe('HTTP method (GET/POST/etc)'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, path, method, brief, max_items, format }) => {
      const db = getDb();
      const maxItems = resolveMaxItems(max_items, brief);
      const repoPath = process.cwd();
      const impact = apiImpact(db, repo, repoPath, path, method);

      if (!impact) {
        return toolResult(format, { found: false }, `route not found: ${method ?? 'any'} ${path}`);
      }

      const summary = compact(
        `${impact.route.method} ${impact.route.path}`,
        `risk ${impact.risk}`,
        `handler ${impact.route.handlerName}`,
        `${impact.handler.callers.length} callers`,
        `${impact.handler.callees.length} callees`,
        `${impact.consumers.length} consumers`,
      );

      const text = [
        summary,
        ...truncList(impact.handler.callers, maxItems, (c) =>
          compact('caller', c.name, `${shortPath(c.filePath)}:${c.line}`),
        ),
        ...truncList(impact.consumers, maxItems, (c) =>
          compact('consumer', `${shortPath(c.file_path)}:${c.line}`, c.access_path),
        ),
      ].join('\n');

      return toolResult(format, impact as unknown as Record<string, unknown>, text);
    },
  );

  // ─── Tool: cypher ──────────────────────────────────────────────────
  registerTool(
    server,
    'graph_query',
    'Run a read-only Cypher-like query over the code graph.',
    {
      repo: z.string().describe('Repo in owner/repo format'),
      query: z.string().describe('Cypher-like query: MATCH (a:kind)-[:rel]->(b) WHERE ... RETURN ...'),
      limit: z.number().optional().default(50).describe('Max rows'),
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, query, limit, format }) => {
      const db = getDb();
      try {
        const result = runGraphQuery(db, repo, query, limit);
        const text = [
          compact(`${result.rowCount} rows`, `cols: ${result.columns.join(', ')}`),
          ...result.rows.slice(0, 30).map(row =>
            Object.entries(row).map(([k, v]) => `${k}=${v}`).join(' | '),
          ),
          result.rowCount > 30 ? `+${result.rowCount - 30} more rows` : '',
        ].filter(Boolean).join('\n');
        return toolResult(format, result as unknown as Record<string, unknown>, text);
      } catch (err) {
        return toolResult(format, { error: (err as Error).message }, `error: ${(err as Error).message}\n\n${graphQuerySchema()}`);
      }
    },
  );

  // ─── Tool: test_impact ─────────────────────────────────────────────
  registerTool(
    server,
    'test_impact',
    'Which tests need to run for given changed symbols?',
    {
      repo: z.string().describe('Repo in owner/repo format'),
      symbol_ids: z.array(z.string()).describe('Changed symbol IDs'),
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo: _repo, symbol_ids, max_items, format }) => {
      const db = getDb();
      const impact = getTestImpact(db, _repo, symbol_ids);
      const maxItems = resolveMaxItems(max_items, true, 10, 20);
      const text = impact.length === 0
        ? 'no test coverage found'
        : truncList(impact, maxItems, (t) =>
            compact(t.testName, t.testFile.split('/').pop() ?? t.testFile, `${t.exercises.length} exercised`, `prio ${t.priority}`),
          ).join('\n');
      return toolResult(format, { tests: impact, count: impact.length }, text);
    },
  );

  // ─── Tool: coverage ─────────────────────────────────────────────────
  registerTool(
    server,
    'coverage',
    'Test coverage stats: tests, covered symbols, gaps.',
    {
      repo: z.string().describe('Repo in owner/repo format'),
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo: _repo, max_items, format }) => {
      const db = getDb();
      const stats = getCoverageStats(db, _repo);
      const maxItems = resolveMaxItems(max_items, true, 5, 15);
      const text = [
        compact(`tests ${stats.totalTests}`, `covered ${stats.totalCoveredSymbols}`, `avg ${stats.avgSymbolsPerTest}/test`, `uncovered exports ${stats.uncoveredSymbols}`),
        ...truncList(stats.uncoveredExportedSymbols, maxItems, (s) =>
          compact('uncovered', s.name, s.file_path.split('/').pop() ?? s.file_path),
        ),
      ].join('\n');
      return toolResult(format, stats as unknown as Record<string, unknown>, text);
    },
  );
}
