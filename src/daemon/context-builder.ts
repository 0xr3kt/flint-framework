import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../db/index.js';
import { getPullRequests } from '../db/queries/pull_requests.js';
import { getOpenConflicts } from '../db/queries/conflicts.js';
import { getFileTouchesForBranch } from '../db/queries/file_touch_index.js';
import { setContextCache, getTeamStateHash } from '../db/queries/context_cache.js';
import type { ContextTier } from '../types.js';

interface DecisionRecord {
  schema_version: number;
  id: string;
  timestamp: string;
  author: string;
  type: string;
  title: string;
  body: string;
  status?: string;
  expires_at?: string | null;
  supersedes?: string[];
}

/** Reads all active decisions from .devsync/decisions/ */
function readDecisions(limit = 10): DecisionRecord[] {
  const decisionsDir = join(process.cwd(), '.devsync', 'decisions');
  if (!existsSync(decisionsDir)) return [];

  try {
    const files = readdirSync(decisionsDir)
      .filter((f) => f.endsWith('.json') && !f.endsWith('.votes.json'))
      .sort()
      .reverse() // most recent first
      .slice(0, limit * 2); // read extra to account for superseded ones

    const now = new Date();
    const decisions: DecisionRecord[] = [];
    const supersededIds = new Set<string>();

    // First pass: collect supersedes chains
    for (const file of files) {
      try {
        const d = JSON.parse(
          readFileSync(join(decisionsDir, file), 'utf-8'),
        ) as DecisionRecord;
        if (d.supersedes) {
          for (const sid of d.supersedes) supersededIds.add(sid);
        }
      } catch { /* skip malformed */ }
    }

    // Second pass: filter active decisions
    for (const file of files) {
      try {
        const d = JSON.parse(
          readFileSync(join(decisionsDir, file), 'utf-8'),
        ) as DecisionRecord;

        // Skip superseded
        if (supersededIds.has(d.id)) continue;
        // Skip expired
        if (d.expires_at && new Date(d.expires_at) < now) continue;
        // Skip rejected
        if (d.status === 'rejected') continue;

        decisions.push(d);
        if (decisions.length >= limit) break;
      } catch { /* skip malformed */ }
    }

    return decisions;
  } catch {
    return [];
  }
}

/** Formats a unix timestamp as a human-readable relative time */
function relativeTime(unixTs: number): string {
  const seconds = Math.floor(Date.now() / 1000) - unixTs;
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/** Builds the micro context (~200 tokens) */
function buildMicro(repo: string): string {
  const db = getDb();
  const prs = getPullRequests(db, repo, 'open').filter((p) => !p.is_stale);
  const conflicts = getOpenConflicts(db, repo);

  const lines: string[] = [`# DevSync: ${repo}`, ''];

  if (prs.length === 0) {
    lines.push('No active PRs.');
  } else {
    lines.push(`**Active PRs (${prs.length}):**`);
    for (const pr of prs.slice(0, 8)) {
      const age = pr.last_commit_at ? relativeTime(pr.last_commit_at) : 'unknown';
      lines.push(`• @${pr.author_login}: \`${pr.head_branch}\` — "${pr.title}" (${age})`);
    }
    if (prs.length > 8) lines.push(`  ...and ${prs.length - 8} more`);
  }

  lines.push('');

  if (conflicts.length === 0) {
    lines.push('No conflicts detected.');
  } else {
    const critical = conflicts.filter((c) => c.severity === 'critical').length;
    const high = conflicts.filter((c) => c.severity === 'high').length;
    lines.push(`**Conflicts: ${conflicts.length}** (${critical} critical, ${high} high)`);
    for (const c of conflicts.slice(0, 3)) {
      lines.push(
        `⚠️ [${c.severity.toUpperCase()}] @${c.author_a} ↔ @${c.author_b}: ${c.shared_files.slice(0, 2).join(', ')}${c.shared_files.length > 2 ? ` +${c.shared_files.length - 2} more` : ''}`,
      );
    }
    if (conflicts.length > 3) lines.push(`  ...and ${conflicts.length - 3} more`);
  }

  return lines.join('\n');
}

/** Builds the standard context (~1500 tokens) */
function buildStandard(repo: string): string {
  const db = getDb();
  const prs = getPullRequests(db, repo, 'open').filter((p) => !p.is_stale);
  const conflicts = getOpenConflicts(db, repo);
  const decisions = readDecisions(5);

  const lines: string[] = [buildMicro(repo), '', '---', ''];

  // PR details
  if (prs.length > 0) {
    lines.push('## Open PRs\n');
    for (const pr of prs.slice(0, 12)) {
      const age = pr.last_commit_at ? relativeTime(pr.last_commit_at) : 'no commits';
      lines.push(`### PR #${pr.pr_number}: ${pr.title}`);
      lines.push(`- Author: @${pr.author_login}`);
      lines.push(`- Branch: \`${pr.head_branch}\` → \`${pr.base_branch}\``);
      lines.push(`- Last commit: ${age}`);

      // Show touched files (up to 5)
      const touches = getFileTouchesForBranch(db, repo, pr.head_branch);
      if (touches.length > 0) {
        const fileList = touches
          .slice(0, 5)
          .map((t) => `\`${t.file_path}\` (+${t.additions}/-${t.deletions})`)
          .join(', ');
        lines.push(`- Files: ${fileList}${touches.length > 5 ? ` +${touches.length - 5} more` : ''}`);
      }
      lines.push('');
    }
  }

  // Conflict details
  if (conflicts.length > 0) {
    lines.push('## Active Conflicts\n');
    for (const c of conflicts) {
      lines.push(`### [${c.severity.toUpperCase()}] @${c.author_a} ↔ @${c.author_b}`);
      lines.push(`- PR #${c.pr_number_a} (\`${c.branch_a}\`) vs PR #${c.pr_number_b} (\`${c.branch_b}\`)`);
      lines.push(`- Shared files: ${c.shared_files.map((f) => `\`${f}\``).join(', ')}`);
      lines.push(`- Detected: ${relativeTime(c.detected_at)}`);
      lines.push('');
    }
  }

  // Recent decisions
  if (decisions.length > 0) {
    lines.push('## Team Decisions\n');
    for (const d of decisions) {
      const status = d.status ? ` [${d.status}]` : '';
      lines.push(`### ${d.title}${status}`);
      lines.push(`- Type: ${d.type} | Author: @${d.author} | ${new Date(d.timestamp).toLocaleDateString()}`);
      lines.push(`- ${d.body.slice(0, 200)}${d.body.length > 200 ? '...' : ''}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

/** Builds the full context (~8000 tokens) */
function buildFull(repo: string): string {
  const db = getDb();
  const prs = getPullRequests(db, repo, 'open');
  const stalePrs = prs.filter((p) => p.is_stale);
  const decisions = readDecisions(20);

  const lines: string[] = [buildStandard(repo)];

  // Stale PRs section
  if (stalePrs.length > 0) {
    lines.push('\n---\n\n## Stale PRs (excluded from conflict detection)\n');
    for (const pr of stalePrs) {
      const age = pr.last_commit_at ? relativeTime(pr.last_commit_at) : 'no commits';
      lines.push(`- PR #${pr.pr_number}: "${pr.title}" by @${pr.author_login} — last activity ${age}`);
    }
  }

  // Full decision history
  if (decisions.length > 5) {
    lines.push('\n---\n\n## Full Decision Log\n');
    for (const d of decisions.slice(5)) {
      lines.push(`**${d.title}** (${d.type}, @${d.author})`);
      lines.push(d.body);
      lines.push('');
    }
  }

  return lines.join('\n');
}

/** Estimates token count (rough approximation: 1 token ≈ 4 chars) */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Main function: builds and caches all three context tiers for a repo.
 * Called after every sync + conflict detection cycle.
 */
export async function buildContext(repo: string): Promise<void> {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const teamStateHash = getTeamStateHash(db, repo) ?? 'unknown';

  const tiers: ContextTier[] = ['micro', 'standard', 'full'];
  const builders: Record<ContextTier, (repo: string) => string> = {
    micro: buildMicro,
    standard: buildStandard,
    full: buildFull,
  };

  for (const tier of tiers) {
    try {
      const content = builders[tier](repo);
      setContextCache(db, {
        repo,
        tier,
        content,
        team_state_hash: teamStateHash,
        generated_at: now,
        token_count: estimateTokens(content),
      });
    } catch (err) {
      console.error(`[context] Failed to build ${tier} context:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`[context] Built micro/standard/full context for ${repo}`);
}
