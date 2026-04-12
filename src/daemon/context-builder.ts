import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { getDb } from '../db/index.js';
import { getPullRequests } from '../db/queries/pull_requests.js';
import { getOpenConflicts } from '../db/queries/conflicts.js';
import { getFileTouchesForBranch } from '../db/queries/file_touch_index.js';
import { getMergedPrsSince } from '../db/queries/file_history.js';
import { getAcceptedDecisions, getPendingDecisions } from '../db/queries/harvested_decisions.js';
import { getRecentCommits, type RepoCommit } from '../db/queries/repo_commits.js';
import { setContextCache, getTeamStateHash } from '../db/queries/context_cache.js';
import type { ContextTier, PullRequest, ConflictAlert, FileTouchEntry } from '../types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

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

interface HotZone {
  dir: string;
  pr_count: number;
  authors: Set<string>;
  conflict_severity: ConflictAlert['severity'] | null;
}

interface BranchState {
  name: string;
  ahead: number;
  behind: number;
  base: string;
}

interface MergedPR {
  pr_number: number;
  author_login: string;
  merged_at: number;
  files: string[];
}

// ---------------------------------------------------------------------------
// Data gathering helpers
// ---------------------------------------------------------------------------

/** Reads all active decisions from .devsync/decisions/ */
function readLocalDecisions(limit = 10): DecisionRecord[] {
  const decisionsDir = join(process.cwd(), '.devsync', 'decisions');
  if (!existsSync(decisionsDir)) return [];

  try {
    const files = readdirSync(decisionsDir)
      .filter((f) => f.endsWith('.json') && !f.endsWith('.votes.json'))
      .sort()
      .reverse()
      .slice(0, limit * 2);

    const now = new Date();
    const decisions: DecisionRecord[] = [];
    const supersededIds = new Set<string>();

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

    for (const file of files) {
      try {
        const d = JSON.parse(
          readFileSync(join(decisionsDir, file), 'utf-8'),
        ) as DecisionRecord;
        if (supersededIds.has(d.id)) continue;
        if (d.expires_at && new Date(d.expires_at) < now) continue;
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

/** Compute hotmap from file_touch_index */
function computeHotmap(repo: string, prs: PullRequest[], conflicts: ConflictAlert[]): HotZone[] {
  const db = getDb();
  const dirMap = new Map<string, { prs: Set<number>; authors: Set<string> }>();

  for (const pr of prs) {
    if (pr.is_stale) continue;
    const touches = getFileTouchesForBranch(db, repo, pr.head_branch);
    for (const t of touches) {
      const dir = t.file_path.includes('/') ? t.file_path.split('/').slice(0, -1).join('/') : '.';
      let entry = dirMap.get(dir);
      if (!entry) {
        entry = { prs: new Set(), authors: new Set() };
        dirMap.set(dir, entry);
      }
      entry.prs.add(pr.pr_number);
      entry.authors.add(pr.author_login);
    }
  }

  // Overlay conflict severity
  const dirSeverity = new Map<string, ConflictAlert['severity']>();
  const sevOrder = { critical: 4, high: 3, medium: 2, low: 1 };
  for (const c of conflicts) {
    for (const f of c.shared_files) {
      const dir = f.includes('/') ? f.split('/').slice(0, -1).join('/') : '.';
      const current = dirSeverity.get(dir);
      if (!current || sevOrder[c.severity] > sevOrder[current]) {
        dirSeverity.set(dir, c.severity);
      }
    }
  }

  return Array.from(dirMap.entries())
    .map(([dir, data]) => ({
      dir,
      pr_count: data.prs.size,
      authors: data.authors,
      conflict_severity: dirSeverity.get(dir) ?? null,
    }))
    .filter((h) => h.pr_count >= 2 || h.conflict_severity)
    .sort((a, b) => b.pr_count - a.pr_count);
}

/** Get current branch state (ahead/behind) */
function getBranchState(): BranchState | null {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf-8', timeout: 5000 }).trim();
    const base = execSync('git rev-parse --abbrev-ref HEAD@{upstream} 2>/dev/null || echo main', { encoding: 'utf-8', timeout: 5000 }).trim() || 'main';

    let ahead = 0;
    let behind = 0;
    try {
      const counts = execSync(`git rev-list --left-right --count ${base}...${branch} 2>/dev/null`, { encoding: 'utf-8', timeout: 5000 }).trim();
      const [b, a] = counts.split('\t').map(Number);
      behind = b ?? 0;
      ahead = a ?? 0;
    } catch { /* no upstream */ }

    return { name: branch, ahead, behind, base };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function relativeTime(unixTs: number): string {
  const seconds = Math.floor(Date.now() / 1000) - unixTs;
  if (seconds < 0) return 'just now';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function relativeAge(unixTs: number): string {
  const seconds = Math.floor(Date.now() / 1000) - unixTs;
  if (seconds < 60) return '<1m';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function severityIcon(sev: string): string {
  switch (sev) {
    case 'critical': return 'CRITICAL';
    case 'high': return 'HIGH';
    case 'medium': return 'MEDIUM';
    default: return 'LOW';
  }
}

function prStatus(pr: PullRequest): string {
  const parts: string[] = [];
  if (pr.is_draft) parts.push('draft');
  if (pr.ci_status) parts.push(`ci:${pr.ci_status}`);
  if (pr.review_decision) parts.push(pr.review_decision.toLowerCase());
  if (pr.approvals_count && pr.approvals_count > 0) parts.push(`${pr.approvals_count} approval${pr.approvals_count > 1 ? 's' : ''}`);
  return parts.join(', ') || 'open';
}

function truncPath(path: string, maxLen = 50): string {
  if (path.length <= maxLen) return path;
  return '...' + path.slice(path.length - maxLen + 3);
}

/** Estimates token count (rough approximation: 1 token ~ 4 chars) */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------------------
// Data snapshot — gathered once per build cycle
// ---------------------------------------------------------------------------

interface DataSnapshot {
  repo: string;
  now: number;
  isoTs: string;
  prs: PullRequest[];
  activePrs: PullRequest[];
  stalePrs: PullRequest[];
  conflicts: ConflictAlert[];
  localDecisions: DecisionRecord[];
  harvestedDecisions: Array<{ id: string; repo: string; pr_number: number; title: string; body: string; detected_at: number; accepted: number }>;
  hotmap: HotZone[];
  mergedPrs: MergedPR[];
  teamCommits: RepoCommit[];
  branch: BranchState | null;
  syncAge: string;
}

function gatherData(repo: string): DataSnapshot {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const isoTs = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const prs = getPullRequests(db, repo, 'open');
  const activePrs = prs.filter((p) => !p.is_stale);
  const stalePrs = prs.filter((p) => p.is_stale);
  const conflicts = getOpenConflicts(db, repo);
  const localDecisions = readLocalDecisions(20);
  const harvestedDecisions = [
    ...getAcceptedDecisions(db, repo),
    ...getPendingDecisions(db, repo),
  ];
  const hotmap = computeHotmap(repo, activePrs, conflicts);
  const mergedPrs = getMergedPrsSince(db, repo, now - 7 * 86400); // last 7 days
  const teamCommits = getRecentCommits(db, repo, 7, 100); // last 7 days, up to 100
  const branch = getBranchState();

  // Freshness
  const lastSync = prs.length > 0
    ? Math.max(...prs.map((p) => p.updated_at))
    : now;
  const syncAge = relativeAge(lastSync);

  return { repo, now, isoTs, prs, activePrs, stalePrs, conflicts, localDecisions, harvestedDecisions, hotmap, mergedPrs, teamCommits, branch, syncAge };
}

// ---------------------------------------------------------------------------
// MICRO tier (~200 tokens)
// ---------------------------------------------------------------------------

function buildMicro(data: DataSnapshot): string {
  const lines: string[] = [];
  const { repo, isoTs, activePrs, conflicts, hotmap, localDecisions, harvestedDecisions, mergedPrs, teamCommits, branch, syncAge } = data;

  lines.push('<!-- DEVSYNC:MICRO:v1 -->');
  lines.push(`as_of: ${isoTs}`);
  lines.push(`repo: ${repo}`);
  if (branch) {
    lines.push(`branch: ${branch.name} -> ${branch.base}`);
  }
  lines.push(`freshness: prs=${syncAge} conflicts=${syncAge} commits=${syncAge}`);
  lines.push('');
  lines.push('ALERTS');

  // Conflicts — highest priority
  if (conflicts.length > 0) {
    for (const c of conflicts.slice(0, 4)) {
      const filesStr = c.shared_files.slice(0, 2).join(', ');
      const extra = c.shared_files.length > 2 ? ` +${c.shared_files.length - 2}` : '';
      lines.push(`- CONFLICT ${severityIcon(c.severity)} ${filesStr}${extra}; with @${c.author_a} (pr#${c.pr_number_a}) vs @${c.author_b} (pr#${c.pr_number_b}); action:sync first [conf#${c.id}]`);
    }
    if (conflicts.length > 4) lines.push(`- ...and ${conflicts.length - 4} more conflicts`);
  }

  // Active decisions
  const decisions = [...localDecisions.slice(0, 2), ...harvestedDecisions.filter(d => d.accepted === 1).slice(0, 2)];
  for (const d of decisions.slice(0, 2)) {
    const title = 'title' in d ? d.title : '';
    const src = 'id' in d && typeof d.id === 'string' ? `dec#${d.id}` : 'local';
    lines.push(`- DECISION ${title} [${src}]`);
  }

  // Hot zones
  for (const h of hotmap.slice(0, 2)) {
    const sev = h.conflict_severity ? `; conflict:${h.conflict_severity}` : '';
    lines.push(`- HOT ${h.dir}; active:${h.pr_count}prs/${h.authors.size}authors${sev} [heat]`);
  }

  // Recent merges
  for (const m of mergedPrs.slice(0, 2)) {
    lines.push(`- RECENT pr#${m.pr_number} merged by @${m.author_login} ${relativeTime(m.merged_at)}; ${m.files.length} files [merge]`);
  }

  // Team commits summary
  if (teamCommits.length > 0) {
    const authors = new Map<string, number>();
    for (const c of teamCommits) authors.set(c.author_login, (authors.get(c.author_login) ?? 0) + 1);
    const topAuthors = [...authors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const authStr = topAuthors.map(([a, n]) => `@${a}(${n})`).join(', ');
    lines.push(`- COMMITS ${teamCommits.length} in 7d by ${authors.size} authors: ${authStr} [commits]`);
  }

  // Branch state
  if (branch && (branch.ahead > 0 || branch.behind > 0)) {
    lines.push(`- BRANCH ahead:${branch.ahead} behind:${branch.behind} [branch]`);
  }

  // PR summary if no alerts
  if (conflicts.length === 0 && hotmap.length === 0 && mergedPrs.length === 0) {
    if (activePrs.length === 0) {
      lines.push('- No active PRs or conflicts.');
    } else {
      lines.push(`- ${activePrs.length} active PR${activePrs.length > 1 ? 's' : ''}, no conflicts detected.`);
    }
  }

  lines.push('<!-- /DEVSYNC -->');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// STANDARD tier (~1500 tokens)
// ---------------------------------------------------------------------------

function buildStandard(data: DataSnapshot): string {
  const lines: string[] = [];
  const { repo, isoTs, activePrs, conflicts, localDecisions, harvestedDecisions, hotmap, mergedPrs, branch, syncAge } = data;

  // Header
  lines.push('<!-- DEVSYNC:STANDARD:v1 -->');
  lines.push(`as_of: ${isoTs}`);
  lines.push(`repo: ${repo}`);
  if (branch) {
    lines.push(`branch: ${branch.name} -> ${branch.base}`);
  }
  lines.push(`freshness: prs=${syncAge} conflicts=${syncAge} decisions=${syncAge}`);
  lines.push('');

  // Section 1: Critical Alerts
  lines.push('## 1. Critical Alerts');
  const criticalConflicts = conflicts.filter((c) => c.severity === 'critical' || c.severity === 'high');
  if (criticalConflicts.length > 0) {
    for (const c of criticalConflicts.slice(0, 3)) {
      const filesStr = c.shared_files.slice(0, 3).join(', ');
      const reasons = (c.reasons ?? []).slice(0, 2).join('; ');
      lines.push(`- ${severityIcon(c.severity)} overlap in ${filesStr}; @${c.author_a} (pr#${c.pr_number_a}) vs @${c.author_b} (pr#${c.pr_number_b}). ${reasons}. [conf#${c.id}]`);
    }
  } else {
    lines.push('- No critical alerts.');
  }
  lines.push('');

  // Section 2: Who Is Working On What
  lines.push('## 2. Who Is Working On What');
  if (activePrs.length > 0) {
    lines.push('| owner | branch/pr | summary | status | age |');
    lines.push('|-------|-----------|---------|--------|-----|');
    for (const pr of activePrs.slice(0, 10)) {
      const age = pr.last_commit_at ? relativeAge(pr.last_commit_at) : '?';
      lines.push(`| @${pr.author_login} | pr#${pr.pr_number} | ${pr.title.slice(0, 60)} | ${prStatus(pr)} | ${age} |`);
    }
    if (activePrs.length > 10) lines.push(`| ... | ${activePrs.length - 10} more PRs | | | |`);
  } else {
    lines.push('No active PRs.');
  }
  lines.push('');

  // Section 3: Collision Map
  lines.push('## 3. Collision Map');
  if (conflicts.length > 0) {
    lines.push('| path | others | severity | recommended_posture |');
    lines.push('|------|--------|----------|---------------------|');
    // Group by shared file
    const fileConflicts = new Map<string, { authors: Set<string>; prs: Set<string>; severity: ConflictAlert['severity']; id: string }>();
    for (const c of conflicts) {
      for (const f of c.shared_files) {
        let entry = fileConflicts.get(f);
        if (!entry) {
          entry = { authors: new Set(), prs: new Set(), severity: c.severity, id: c.id };
          fileConflicts.set(f, entry);
        }
        entry.authors.add(`@${c.author_a}`);
        entry.authors.add(`@${c.author_b}`);
        entry.prs.add(`pr#${c.pr_number_a}`);
        entry.prs.add(`pr#${c.pr_number_b}`);
        const sevOrder = { critical: 4, high: 3, medium: 2, low: 1 };
        if (sevOrder[c.severity] > sevOrder[entry.severity]) {
          entry.severity = c.severity;
        }
      }
    }
    const sortedFiles = Array.from(fileConflicts.entries())
      .sort((a, b) => {
        const sevOrder = { critical: 4, high: 3, medium: 2, low: 1 };
        return sevOrder[b[1].severity] - sevOrder[a[1].severity];
      });
    for (const [file, info] of sortedFiles.slice(0, 8)) {
      const posture = info.severity === 'critical' || info.severity === 'high' ? 'rebase/pull first' : 'inspect before editing';
      lines.push(`| ${truncPath(file)} | ${Array.from(info.authors).join(', ')} | ${info.severity} | ${posture} [conf#${info.id}] |`);
    }
    if (sortedFiles.length > 8) lines.push(`| ... | ${sortedFiles.length - 8} more files | | |`);
  } else {
    lines.push('No conflicts detected.');
  }
  lines.push('');

  // Section 4: Team Decisions To Follow
  lines.push('## 4. Team Decisions To Follow');
  const accepted = harvestedDecisions.filter((d) => d.accepted === 1);
  const allDecisions = [
    ...localDecisions.slice(0, 5).map((d) => ({ title: d.title, body: d.body, src: `dec#${d.id}`, type: d.type })),
    ...accepted.slice(0, 5).map((d) => ({ title: d.title, body: d.body, src: `hdec#${d.id}`, type: 'harvested' })),
  ];
  if (allDecisions.length > 0) {
    for (const d of allDecisions.slice(0, 6)) {
      lines.push(`- ${d.title} | ${d.body.slice(0, 120)}${d.body.length > 120 ? '...' : ''} | [${d.src}]`);
    }
  } else {
    lines.push('No active decisions.');
  }
  lines.push('');

  // Section 5: Hot / Dangerous Areas
  lines.push('## 5. Hot / Dangerous Areas');
  if (hotmap.length > 0) {
    lines.push('| area | activity | reason_risky | source |');
    lines.push('|------|----------|--------------|--------|');
    for (const h of hotmap.slice(0, 6)) {
      const reason = h.conflict_severity ? `conflict:${h.conflict_severity}` : `${h.authors.size} authors concurrent`;
      lines.push(`| ${h.dir} | ${h.pr_count} PRs, ${h.authors.size} authors | ${reason} | [heat] |`);
    }
  } else {
    lines.push('No hot zones.');
  }
  lines.push('');

  // Section 6: Recently Merged That May Affect Me
  lines.push('## 6. Recently Merged');
  if (mergedPrs.length > 0) {
    for (const m of mergedPrs.slice(0, 5)) {
      const filesStr = m.files.slice(0, 3).join(', ');
      const extra = m.files.length > 3 ? ` +${m.files.length - 3}` : '';
      lines.push(`- pr#${m.pr_number} by @${m.author_login} | ${relativeTime(m.merged_at)} | ${filesStr}${extra} [merge]`);
    }
  } else {
    lines.push('No recent merges (7d window).');
  }
  lines.push('');

  // Section 7: Recent Team Commits
  lines.push('## 7. Recent Team Commits');
  if (data.teamCommits.length > 0) {
    // Group by author
    const byAuthor = new Map<string, typeof data.teamCommits>();
    for (const c of data.teamCommits) {
      const list = byAuthor.get(c.author_login) ?? [];
      list.push(c);
      byAuthor.set(c.author_login, list);
    }
    for (const [author, commits] of [...byAuthor.entries()].slice(0, 6)) {
      const recent = commits.slice(0, 3);
      const msgs = recent.map(c => `"${c.message.split('\n')[0]!.slice(0, 50)}" (${relativeTime(c.committed_at)})`).join('; ');
      lines.push(`- @${author} (${commits.length} commits): ${msgs}${commits.length > 3 ? ` +${commits.length - 3} more` : ''} [commits]`);
    }
  } else {
    lines.push('No team commits in the last 7 days.');
  }
  lines.push('');

  // Section 8: My Branch vs Team
  lines.push('## 8. My Branch vs Team');
  if (branch) {
    lines.push(`- ahead:${branch.ahead} behind:${branch.behind}`);
    const myConflicts = conflicts.length;
    lines.push(`- merge_conflicts:${myConflicts}`);
    if (branch.behind > 5) {
      lines.push(`- STALE: ${branch.behind} commits behind ${branch.base}. Consider rebasing.`);
    }
  } else {
    lines.push('- Branch state unknown (not in a git repo or detached HEAD).');
  }
  lines.push('');

  // Section 9: Operating Posture
  lines.push('## 9. Operating Posture');
  lines.push('INFERENCE');
  if (conflicts.some((c) => c.severity === 'critical' || c.severity === 'high')) {
    lines.push('- Pull/rebase before editing files with active conflicts.');
  }
  if (branch && branch.behind > 5) {
    lines.push(`- Branch is ${branch.behind} commits behind — rebase to avoid merge pain.`);
  }
  if (hotmap.length > 0) {
    const hotDirs = hotmap.slice(0, 3).map((h) => h.dir).join(', ');
    lines.push(`- Exercise caution in hot areas: ${hotDirs}.`);
  }
  if (mergedPrs.length > 0) {
    lines.push('- Review recently merged PRs before editing overlapping files.');
  }
  if (conflicts.length === 0 && (!branch || branch.behind < 3) && hotmap.length === 0) {
    lines.push('- Safe to proceed — no conflicts, branch is current, no hot zones.');
  }
  lines.push('');

  // Section 10: Evidence Index
  lines.push('## 10. Evidence Index');
  const seen = new Set<string>();
  for (const c of conflicts.slice(0, 5)) {
    const key = `conf#${c.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- conf#${c.id}: conflict between pr#${c.pr_number_a} and pr#${c.pr_number_b}, ${c.severity}`);
  }
  for (const d of allDecisions.slice(0, 3)) {
    lines.push(`- ${d.src}: ${d.title}`);
  }
  for (const m of mergedPrs.slice(0, 3)) {
    lines.push(`- merge/pr#${m.pr_number}: merged by @${m.author_login}`);
  }
  lines.push('<!-- /DEVSYNC -->');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// FULL tier (~8000 tokens)
// ---------------------------------------------------------------------------

function buildFull(data: DataSnapshot): string {
  const db = getDb();
  const lines: string[] = [];
  const { repo, isoTs, activePrs, stalePrs, conflicts, localDecisions, harvestedDecisions, hotmap, mergedPrs, branch, syncAge } = data;

  // Header
  lines.push('<!-- DEVSYNC:FULL:v1 -->');
  lines.push(`as_of: ${isoTs}`);
  lines.push(`repo: ${repo}`);
  if (branch) {
    lines.push(`branch: ${branch.name} -> ${branch.base}`);
  }
  lines.push(`freshness: prs=${syncAge} conflicts=${syncAge} decisions=${syncAge}`);
  lines.push('');

  // Executive Summary
  lines.push('# Executive Summary');
  const summaryBullets: string[] = [];
  if (conflicts.length > 0) {
    const crit = conflicts.filter((c) => c.severity === 'critical');
    if (crit.length > 0) {
      summaryBullets.push(`${crit.length} critical conflict${crit.length > 1 ? 's' : ''} — highest-risk: ${crit[0]!.shared_files[0]} with pr#${crit[0]!.pr_number_a} vs pr#${crit[0]!.pr_number_b}`);
    } else {
      summaryBullets.push(`${conflicts.length} active conflict${conflicts.length > 1 ? 's' : ''}, none critical`);
    }
  }
  if (hotmap.length > 0) {
    summaryBullets.push(`Hottest area: ${hotmap[0]!.dir} (${hotmap[0]!.pr_count} PRs, ${hotmap[0]!.authors.size} authors)`);
  }
  if (activePrs.length > 0) {
    summaryBullets.push(`${activePrs.length} active PR${activePrs.length > 1 ? 's' : ''} from ${new Set(activePrs.map((p) => p.author_login)).size} contributors`);
  }
  if (branch && branch.behind > 3) {
    summaryBullets.push(`Branch ${branch.name} is ${branch.behind} commits behind ${branch.base}`);
  }
  if (mergedPrs.length > 0) {
    summaryBullets.push(`${mergedPrs.length} PR${mergedPrs.length > 1 ? 's' : ''} merged in the last 7 days`);
  }
  for (const b of summaryBullets) lines.push(`- ${b}`);
  if (summaryBullets.length === 0) lines.push('- Repo is quiet — no conflicts, minimal activity.');
  lines.push('');

  // A. Branch State
  lines.push('# A. Branch State');
  if (branch) {
    lines.push(`- branch: ${branch.name}`);
    lines.push(`- base: ${branch.base}`);
    lines.push(`- ahead: ${branch.ahead}`);
    lines.push(`- behind: ${branch.behind}`);
    lines.push(`- conflicts: ${conflicts.length}`);
  } else {
    lines.push('- unknown (detached HEAD or not in git repo)');
  }
  lines.push('');

  // B. Team Activity Register
  lines.push('# B. Team Activity Register');
  for (const pr of activePrs.slice(0, 15)) {
    const age = pr.last_commit_at ? relativeAge(pr.last_commit_at) : '?';
    const touches = getFileTouchesForBranch(db, repo, pr.head_branch);
    const dirs = [...new Set(touches.map((t) => {
      const parts = t.file_path.split('/');
      return parts.length > 1 ? parts.slice(0, 2).join('/') : '.';
    }))];
    const totalDelta = touches.reduce((sum, t) => sum + t.additions + t.deletions, 0);

    lines.push(`## PR #${pr.pr_number}: ${pr.title}`);
    lines.push(`- author: @${pr.author_login}`);
    lines.push(`- branch: ${pr.head_branch} -> ${pr.base_branch}`);
    lines.push(`- age: ${age}`);
    lines.push(`- status: ${prStatus(pr)}`);
    lines.push(`- files_touched: ${touches.length}`);
    lines.push(`- line_delta: +${touches.reduce((s, t) => s + t.additions, 0)}/-${touches.reduce((s, t) => s + t.deletions, 0)} (${totalDelta} total)`);
    lines.push(`- directories: ${dirs.slice(0, 5).join(', ')}${dirs.length > 5 ? ` +${dirs.length - 5}` : ''}`);
    lines.push(`- sources: [pr#${pr.pr_number}]`);
    lines.push('');
  }
  if (activePrs.length === 0) {
    lines.push('No active PRs.');
    lines.push('');
  }

  // C. Conflict Register
  lines.push('# C. Conflict Register');
  if (conflicts.length > 0) {
    for (const c of conflicts) {
      for (const f of c.shared_files.slice(0, 5)) {
        lines.push(`## ${f}`);
        lines.push(`- severity: ${c.severity}`);
        lines.push(`- owners: @${c.author_a}, @${c.author_b}`);
        lines.push(`- open_prs: pr#${c.pr_number_a}, pr#${c.pr_number_b}`);
        lines.push(`- reasons: ${(c.reasons ?? []).join('; ')}`);
        const posture = c.severity === 'critical' || c.severity === 'high' ? 'rebase first, then edit' : 'inspect PRs before editing';
        lines.push(`- recommended_order: ${posture}`);
        lines.push(`- sources: [conf#${c.id}, pr#${c.pr_number_a}, pr#${c.pr_number_b}]`);
        lines.push('');
      }
    }
  } else {
    lines.push('No conflicts.');
    lines.push('');
  }

  // D. File Touch Index
  lines.push('# D. File Touch Index');
  // Build a map of files -> all PRs touching them
  const fileActivity = new Map<string, { authors: Set<string>; prs: Set<number>; totalChanges: number }>();
  for (const pr of activePrs) {
    const touches = getFileTouchesForBranch(db, repo, pr.head_branch);
    for (const t of touches) {
      let entry = fileActivity.get(t.file_path);
      if (!entry) {
        entry = { authors: new Set(), prs: new Set(), totalChanges: 0 };
        fileActivity.set(t.file_path, entry);
      }
      entry.authors.add(pr.author_login);
      entry.prs.add(pr.pr_number);
      entry.totalChanges += t.additions + t.deletions;
    }
  }
  // Show files touched by 2+ PRs (most interesting)
  const multiTouchFiles = Array.from(fileActivity.entries())
    .filter(([, info]) => info.prs.size >= 2)
    .sort((a, b) => b[1].prs.size - a[1].prs.size);
  for (const [file, info] of multiTouchFiles.slice(0, 10)) {
    lines.push(`## ${file}`);
    lines.push(`- active_authors: ${Array.from(info.authors).map((a) => `@${a}`).join(', ')}`);
    lines.push(`- open_prs: ${Array.from(info.prs).map((p) => `pr#${p}`).join(', ')}`);
    lines.push(`- total_changes: ${info.totalChanges} lines`);
    lines.push('');
  }
  if (multiTouchFiles.length === 0) {
    lines.push('No files touched by multiple PRs.');
    lines.push('');
  }

  // E. Decision Register
  lines.push('# E. Decision Register');
  const accepted = harvestedDecisions.filter((d) => d.accepted === 1);
  const pending = harvestedDecisions.filter((d) => d.accepted === 0);
  const allDecs = [
    ...localDecisions.map((d) => ({
      id: d.id,
      title: d.title,
      body: d.body,
      status: d.status ?? 'active',
      type: d.type,
      author: d.author,
      timestamp: d.timestamp,
      src: `dec#${d.id}`,
    })),
    ...accepted.map((d) => ({
      id: d.id,
      title: d.title,
      body: d.body,
      status: 'accepted',
      type: 'harvested',
      author: `pr#${d.pr_number}`,
      timestamp: new Date(d.detected_at * 1000).toISOString(),
      src: `hdec#${d.id}`,
    })),
    ...pending.map((d) => ({
      id: d.id,
      title: d.title,
      body: d.body,
      status: 'pending',
      type: 'harvested',
      author: `pr#${d.pr_number}`,
      timestamp: new Date(d.detected_at * 1000).toISOString(),
      src: `hdec#${d.id}`,
    })),
  ];
  for (const d of allDecs.slice(0, 15)) {
    lines.push(`## ${d.src}: ${d.title}`);
    lines.push(`- status: ${d.status}`);
    lines.push(`- type: ${d.type}`);
    lines.push(`- author: ${d.author}`);
    lines.push(`- body: ${d.body.slice(0, 300)}${d.body.length > 300 ? '...' : ''}`);
    lines.push(`- source: [${d.src}]`);
    lines.push('');
  }
  if (allDecs.length === 0) {
    lines.push('No decisions recorded.');
    lines.push('');
  }

  // F. Recent Merge Register
  lines.push('# F. Recent Merge Register');
  for (const m of mergedPrs.slice(0, 10)) {
    lines.push(`## pr#${m.pr_number}`);
    lines.push(`- merged_at: ${new Date(m.merged_at * 1000).toISOString().replace(/\.\d+Z$/, 'Z')}`);
    lines.push(`- author: @${m.author_login}`);
    lines.push(`- paths: ${m.files.slice(0, 8).join(', ')}${m.files.length > 8 ? ` +${m.files.length - 8}` : ''}`);
    lines.push(`- source: [merge/pr#${m.pr_number}]`);
    lines.push('');
  }
  if (mergedPrs.length === 0) {
    lines.push('No recent merges (7d window).');
    lines.push('');
  }

  // G. Team Commit Log
  lines.push('# G. Team Commit Log');
  if (data.teamCommits.length > 0) {
    // Group by author
    const commitsByAuthor = new Map<string, RepoCommit[]>();
    for (const c of data.teamCommits) {
      const list = commitsByAuthor.get(c.author_login) ?? [];
      list.push(c);
      commitsByAuthor.set(c.author_login, list);
    }
    for (const [author, commits] of [...commitsByAuthor.entries()]) {
      lines.push(`## @${author} (${commits.length} commits)`);
      for (const c of commits.slice(0, 8)) {
        const msg = c.message.split('\n')[0]!.slice(0, 80);
        const br = c.branch ? ` on ${c.branch}` : '';
        lines.push(`- ${c.short_sha} ${relativeTime(c.committed_at)}${br}: ${msg}`);
      }
      if (commits.length > 8) lines.push(`- ...and ${commits.length - 8} more`);
      lines.push('');
    }
  } else {
    lines.push('No team commits in the last 7 days.');
    lines.push('');
  }

  // H. Hotspot / Heatmap
  lines.push('# H. Hotspot / Heatmap');
  for (const h of hotmap.slice(0, 10)) {
    lines.push(`## ${h.dir}`);
    lines.push(`- authors: ${Array.from(h.authors).map((a) => `@${a}`).join(', ')}`);
    lines.push(`- prs: ${h.pr_count}`);
    lines.push(`- conflict_overlay: ${h.conflict_severity ?? 'none'}`);
    lines.push(`- source: [heat]`);
    lines.push('');
  }
  if (hotmap.length === 0) {
    lines.push('No hot zones.');
    lines.push('');
  }

  // H. Stale PRs
  if (stalePrs.length > 0) {
    lines.push('# I. Stale PRs (excluded from conflict detection)');
    for (const pr of stalePrs.slice(0, 10)) {
      const age = pr.last_commit_at ? relativeTime(pr.last_commit_at) : 'no commits';
      lines.push(`- pr#${pr.pr_number}: "${pr.title}" by @${pr.author_login} — last activity ${age}`);
    }
    lines.push('');
  }

  // I. Operating Posture
  lines.push('# J. Operating Posture');
  lines.push('INFERENCE');
  if (conflicts.some((c) => c.severity === 'critical')) {
    lines.push('- CRITICAL conflicts exist — resolve before any editing in affected files.');
  }
  if (conflicts.some((c) => c.severity === 'high')) {
    lines.push('- HIGH severity overlaps — pull/rebase before touching conflicted paths.');
  }
  if (branch && branch.behind > 5) {
    lines.push(`- Branch is ${branch.behind} commits behind ${branch.base} — rebase recommended.`);
  }
  if (hotmap.length > 0) {
    const hotDirs = hotmap.slice(0, 3).map((h) => h.dir);
    lines.push(`- Hot areas (proceed with care): ${hotDirs.join(', ')}`);
  }
  if (mergedPrs.length > 0) {
    lines.push('- Recent merges may affect your work — review before editing overlapping files.');
  }
  // Safe zones
  const conflictedFiles = new Set(conflicts.flatMap((c) => c.shared_files));
  const hotDirSet = new Set(hotmap.map((h) => h.dir));
  if (conflictedFiles.size === 0 && hotDirSet.size === 0) {
    lines.push('- Safe to proceed — no conflicts or hot zones detected.');
  }
  lines.push('');

  // J. Evidence Index
  lines.push('# K. Evidence Index');
  const evidence = new Set<string>();
  for (const c of conflicts) {
    const key = `conf#${c.id}`;
    if (!evidence.has(key)) {
      evidence.add(key);
      lines.push(`- conf#${c.id}: conflict ${c.severity} between pr#${c.pr_number_a} (@${c.author_a}) and pr#${c.pr_number_b} (@${c.author_b})`);
    }
  }
  for (const pr of activePrs.slice(0, 10)) {
    lines.push(`- pr#${pr.pr_number}: open PR by @${pr.author_login} on ${pr.head_branch}`);
  }
  for (const d of allDecs.slice(0, 5)) {
    lines.push(`- ${d.src}: ${d.title}`);
  }
  for (const m of mergedPrs.slice(0, 5)) {
    lines.push(`- merge/pr#${m.pr_number}: merged by @${m.author_login} at ${new Date(m.merged_at * 1000).toISOString().replace(/\.\d+Z$/, 'Z')}`);
  }
  lines.push('<!-- /DEVSYNC -->');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Main function: builds and caches all three context tiers for a repo.
 * Called after every sync + conflict detection cycle.
 */
export async function buildContext(repo: string): Promise<void> {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const teamStateHash = getTeamStateHash(db, repo) ?? 'unknown';

  // Gather data once — all three tiers share the same snapshot
  const data = gatherData(repo);

  const tiers: ContextTier[] = ['micro', 'standard', 'full'];
  const builders: Record<ContextTier, (data: DataSnapshot) => string> = {
    micro: buildMicro,
    standard: buildStandard,
    full: buildFull,
  };

  for (const tier of tiers) {
    try {
      const content = builders[tier](data);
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

/** Export readDecisions for use in App.tsx */
export { readLocalDecisions as readDecisions };
