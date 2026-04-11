import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../db/index.js';
import {
  upsertPullRequest,
  getPullRequests,
  markPrClosed,
  updateActivityScores,
} from '../db/queries/pull_requests.js';
import {
  upsertFileTouches,
  clearBranchFiles,
} from '../db/queries/file_touch_index.js';
import { archivePrFiles } from '../db/queries/file_history.js';
import { upsertHarvestedDecision } from '../db/queries/harvested_decisions.js';
import { upsertPatches } from '../db/queries/pr_patches.js';
import { upsertCommits, cleanOldCommits } from '../db/queries/repo_commits.js';
import type { RepoCommit } from '../db/queries/repo_commits.js';
import {
  getTeamStateHash,
  setTeamStateHash,
  invalidateContextCache,
} from '../db/queries/context_cache.js';
import { GitHubClient } from '../github/client.js';
import type { DevSyncConfig, FileTouchEntry } from '../types.js';

function loadConfig(): DevSyncConfig | null {
  const configPath = join(process.cwd(), '.devsync', 'config.json');
  if (!existsSync(configPath)) return null;
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8')) as DevSyncConfig;
  } catch {
    return null;
  }
}

/**
 * Computes a deterministic hash of the current team state.
 * Hash changes whenever: a PR is opened/closed, or the head SHA of any PR changes.
 * This drives context cache invalidation.
 */
function computeTeamStateHash(
  prs: Array<{ pr_number: number; last_commit_sha: string | null; state: string }>
): string {
  const stateStr = prs
    .filter((p) => p.state === 'open')
    .sort((a, b) => a.pr_number - b.pr_number)
    .map((p) => `${p.pr_number}:${p.last_commit_sha ?? 'none'}`)
    .join('|');
  return createHash('sha256').update(stateStr).digest('hex').slice(0, 16);
}

/**
 * Computes adaptive poll interval based on recent commit activity.
 * More active repos get polled more frequently.
 */
export function computePollInterval(prCount: number, recentCommitsPerHour: number): number {
  // Aggressive polling — 304 (Not Modified) responses are free and don't count against rate limit
  if (recentCommitsPerHour > 10) return 15 * 1000;   // 15 seconds (very active)
  if (recentCommitsPerHour > 1)  return 30 * 1000;   // 30 seconds
  if (prCount === 0)             return 60 * 1000;    // 60 seconds (quiet repo)
  return 30 * 1000;                                    // 30 seconds (default)
}

/**
 * Parses a unified diff patch string and extracts the new-file line ranges for each hunk.
 * Returns an array of {start, end} objects for the + side of the diff.
 * Example patch hunk header: "@@ -10,5 +12,8 @@"
 */
function parseLineRanges(patch: string | null | undefined): Array<{ start: number; end: number }> {
  if (!patch) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  const hunkRegex = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  let match: RegExpExecArray | null;
  while ((match = hunkRegex.exec(patch)) !== null) {
    const start = parseInt(match[1]!, 10);
    const count = match[2] !== undefined ? parseInt(match[2], 10) : 1;
    if (count > 0) {
      ranges.push({ start, end: start + count - 1 });
    }
  }
  return ranges;
}

/**
 * Scans a PR body for decision markers and returns extracted decisions.
 * Looks for: ## Decision, ## ADR, > [!IMPORTANT], **Decision:**, ## Architecture Decision
 */
function harvestDecisionsFromPR(prBody: string | null, prTitle: string): Array<{ title: string; body: string }> {
  if (!prBody || prBody.trim().length < 20) return [];
  const decisions: Array<{ title: string; body: string }> = [];

  // Pattern 1: ## Decision or ## ADR or ## Architecture Decision section
  const sectionRegex = /^#{1,3}\s+(Decision|ADR|Architecture Decision|Tech Decision)[:\s]*(.*)$/gim;
  let match: RegExpExecArray | null;
  while ((match = sectionRegex.exec(prBody)) !== null) {
    const sectionTitle = match[2]?.trim() || prTitle;
    // Grab the next ~3 lines as body
    const afterHeader = prBody.slice(match.index + match[0].length).trimStart();
    const bodyLines = afterHeader.split('\n').slice(0, 4).join(' ').trim();
    if (bodyLines.length > 10) {
      decisions.push({ title: sectionTitle || prTitle, body: bodyLines.slice(0, 300) });
    }
  }

  // Pattern 2: > [!IMPORTANT] blockquote
  const importantRegex = />\s*\[!IMPORTANT\]\s*\n((?:>.*\n?)+)/gim;
  while ((match = importantRegex.exec(prBody)) !== null) {
    const body = match[1]!.replace(/^>\s*/gm, '').trim();
    if (body.length > 10) {
      decisions.push({ title: prTitle, body: body.slice(0, 300) });
    }
  }

  // Pattern 3: **Decision:** inline
  const inlineRegex = /\*\*Decision[:\s]+\*\*(.*?)(?:\n|$)/gi;
  while ((match = inlineRegex.exec(prBody)) !== null) {
    const body = match[1]!.trim();
    if (body.length > 10) {
      decisions.push({ title: prTitle, body: body.slice(0, 300) });
    }
  }

  return decisions;
}

/**
 * Main sync function. Fetches open PRs and syncs to SQLite.
 * Returns stats about what changed.
 */
export async function syncRepo(repo: string): Promise<{
  prsUpserted: number;
  prsClosed: number;
  stateChanged: boolean;
  pollIntervalMs: number;
}> {
  const db = getDb();
  const config = loadConfig();
  if (!config) throw new Error('No .devsync/config.json found. Run `devsync init` first.');

  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`Invalid repo format: ${repo}`);

  const client = new GitHubClient(db);

  if (!client.hasToken) {
    console.log(`[sync] No GitHub token — skipping PR sync. Code intelligence still active.`);
    return { prsUpserted: 0, prsClosed: 0, stateChanged: false, pollIntervalMs: 60_000 };
  }

  const now = Math.floor(Date.now() / 1000);

  // Fetch all open PRs from GitHub (paginated)
  console.log(`[sync] Fetching PRs for ${repo}...`);
  const githubPRs = await client.fetchOpenPRs(owner, name);
  console.log(`[sync] Got ${githubPRs.length} open PRs`);

  // Track which PRs we see this cycle
  const seenPrNumbers = new Set<number>();

  let prsUpserted = 0;
  let recentCommitCount = 0;

  for (const gpr of githubPRs) {
    seenPrNumbers.add(gpr.number);

    // Parse last commit info
    const lastCommit = gpr.commits.nodes[0]?.commit;
    const lastCommitAt = lastCommit
      ? Math.floor(new Date(lastCommit.committedDate).getTime() / 1000)
      : null;
    const lastCommitSha = lastCommit?.oid ?? null;

    // Count "recent" commits (within last 24 hours) for velocity calc
    if (lastCommitAt && now - lastCommitAt < 86400) {
      recentCommitCount++;
    }

    // Extract review/CI readiness data
    const reviewDecision = gpr.reviewDecision ?? null;
    const ciStatus = gpr.commits.nodes[0]?.commit.statusCheckRollup?.state?.toLowerCase() ?? null;
    const approvalsCount = gpr.reviews.totalCount ?? 0;
    const isDraft = gpr.isDraft ? 1 : 0;

    // Upsert PR record
    upsertPullRequest(db, {
      repo,
      pr_number: gpr.number,
      author_login: gpr.author?.login ?? 'unknown',
      title: gpr.title,
      head_branch: gpr.headRefName,
      base_branch: gpr.baseRefName,
      head_repo: gpr.headRepository.nameWithOwner,
      state: 'open',
      last_commit_at: lastCommitAt,
      last_commit_sha: lastCommitSha,
      merge_base_sha: null, // We'd need a separate API call per PR — skip for now
      activity_score: 1.0,  // Will be recalculated by updateActivityScores
      is_stale: 0,
      is_draft: isDraft,
      review_decision: reviewDecision,
      ci_status: ciStatus,
      approvals_count: approvalsCount,
      updated_at: now,
    });

    // Sync file touches for this branch
    // Only update if files list is non-empty (GitHub may limit this)
    if (gpr.files.nodes.length > 0) {
      clearBranchFiles(db, repo, gpr.headRefName);
      const touches: FileTouchEntry[] = gpr.files.nodes.map((f) => {
        const lineRanges = parseLineRanges(f.patch ?? null);
        return {
          file_path: f.path,
          repo,
          branch: gpr.headRefName,
          pr_number: gpr.number,
          author_login: gpr.author?.login ?? 'unknown',
          additions: f.additions,
          deletions: f.deletions,
          line_ranges: lineRanges.length > 0 ? JSON.stringify(lineRanges) : null,
          updated_at: now,
        };
      });
      upsertFileTouches(db, touches);

      // Store diff patches for each file
      const patches = gpr.files.nodes
        .filter(f => f.patch)
        .map(f => ({
          repo, pr_number: gpr.number, file_path: f.path,
          patch: f.patch ?? null, additions: f.additions, deletions: f.deletions, updated_at: now,
        }));
      if (patches.length > 0) upsertPatches(db, patches);
    }

    // Harvest decisions from PR body
    const harvested = harvestDecisionsFromPR(gpr.body ?? null, gpr.title);
    for (const d of harvested) {
      upsertHarvestedDecision(db, repo, gpr.number, d.title, d.body);
    }

    prsUpserted++;
  }

  // Mark PRs that are no longer open as closed
  const existingOpenPRs = getPullRequests(db, repo, 'open');
  let prsClosed = 0;
  for (const existing of existingOpenPRs) {
    if (!seenPrNumbers.has(existing.pr_number)) {
      // Archive files to history before closing
      archivePrFiles(db, repo, existing.pr_number, now);
      markPrClosed(db, repo, existing.pr_number);
      prsClosed++;
    }
  }

  // Fetch recent commits from default branch (team activity)
  try {
    const baseBranch = config.base_branch ?? 'main';
    const commitNodes = await client.fetchRecentCommits(owner, name, baseBranch, 30);
    const commits: RepoCommit[] = commitNodes.map(c => ({
      sha: c.oid,
      repo,
      short_sha: c.abbreviatedOid,
      author_login: c.author.user?.login ?? 'unknown',
      author_name: c.author.name ?? 'unknown',
      message: c.message.split('\n')[0]!,  // first line only
      committed_at: Math.floor(new Date(c.committedDate).getTime() / 1000),
      branch: c.associatedPullRequests.nodes[0]?.headRefName ?? baseBranch,
    }));
    if (commits.length > 0) {
      upsertCommits(db, commits);
    }
    // Cleanup commits older than 90 days
    cleanOldCommits(db, repo, 90);
  } catch (err) {
    // Non-fatal — commits are supplementary data
    console.log(`[sync] Could not fetch commits: ${err instanceof Error ? err.message : err}`);
  }

  // Detect stacked PRs: if PR B's base branch is another PR's head branch, they're stacked
  syncStackedPRRelationships(db, repo, githubPRs);

  // Update activity scores (decay based on last commit time)
  updateActivityScores(db, repo);

  // Compute new team state hash
  const allPRs = getPullRequests(db, repo, 'open');
  const newHash = computeTeamStateHash(allPRs);
  const oldHash = getTeamStateHash(db, repo);
  const stateChanged = newHash !== oldHash;

  if (stateChanged) {
    setTeamStateHash(db, repo, newHash);
    invalidateContextCache(db, repo);
    console.log(`[sync] Team state changed (${oldHash?.slice(0, 8) ?? 'none'} → ${newHash.slice(0, 8)})`);
  }

  // Compute adaptive poll interval
  const recentCommitsPerHour = recentCommitCount; // rough approximation (1 day / 24)
  const pollIntervalMs = computePollInterval(githubPRs.length, recentCommitsPerHour);

  return { prsUpserted, prsClosed, stateChanged, pollIntervalMs };
}

/**
 * Detects stacked PR relationships and stores them in pr_relationships.
 * A PR is "stacked" on another if its base branch is another PR's head branch.
 */
function syncStackedPRRelationships(
  db: ReturnType<typeof getDb>,
  repo: string,
  prs: Array<{ number: number; headRefName: string; baseRefName: string }>
): void {
  // Build a map of headBranch → prNumber
  const headBranchToPr = new Map<string, number>();
  for (const pr of prs) {
    headBranchToPr.set(pr.headRefName, pr.number);
  }

  // For each PR, check if its base branch is another PR's head branch
  for (const pr of prs) {
    const parentPrNumber = headBranchToPr.get(pr.baseRefName);
    if (parentPrNumber && parentPrNumber !== pr.number) {
      // This PR is stacked on parentPr
      db.prepare(`
        INSERT OR REPLACE INTO pr_relationships (repo, parent_pr, child_pr, relationship)
        VALUES (?, ?, ?, 'stacked')
      `).run(repo, parentPrNumber, pr.number);
    }
  }

  // Clean up relationships for PRs that are no longer open
  db.prepare(`
    DELETE FROM pr_relationships
    WHERE repo = ?
      AND (
        parent_pr NOT IN (SELECT pr_number FROM pull_requests WHERE repo = ? AND state = 'open')
        OR child_pr NOT IN (SELECT pr_number FROM pull_requests WHERE repo = ? AND state = 'open')
      )
  `).run(repo, repo, repo);
}
