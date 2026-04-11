import { useState, useEffect, useCallback } from 'react';
import { execSync } from 'node:child_process';
import { sendToDaemon } from '../../mcp/daemon-client.js';
import type { ConflictAlert, PullRequest } from '../../types.js';

export interface HotZone {
  dir: string;
  pr_count: number;
  conflict_severity: string | null;
}

export interface Decision {
  id: string;
  type: string;
  title: string;
  body: string;
  author: string;
  timestamp: string;
  status?: string;
}

export interface GitCommit {
  hash: string;
  short_hash: string;
  author_name: string;
  timestamp: number;
  message: string;
  branch: string;
  files: Array<{ path: string; status: string }>;
}

export interface GitBranch {
  name: string;
  last_commit_at: number;
  author: string;
  is_current: boolean;
  ahead: number;
  behind: number;
}

export interface ActivityData {
  commits: GitCommit[];
  branches: GitBranch[];
  stats: {
    total_commits_30d: number;
    contributors_30d: string[];
    most_active_dirs: Array<{ dir: string; commit_count: number }>;
  };
}

export interface DaemonData {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  hotmap: HotZone[];
  decisions: Decision[];
  context: string | null;
  activity: ActivityData | null;
  currentBranch: string | null;
  dataAge: number | null;
  loading: boolean;
  error: string | null;
  lastRefreshed: Date | null;
}

function getCurrentBranch(): string | null {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

export function useDaemon(repo: string, refreshIntervalMs = 30_000): DaemonData & { refresh: () => Promise<void> } {
  const [data, setData] = useState<DaemonData>({
    prs: [],
    conflicts: [],
    hotmap: [],
    decisions: [],
    context: null,
    activity: null,
    currentBranch: getCurrentBranch(),
    dataAge: null,
    loading: true,
    error: null,
    lastRefreshed: null,
  });

  const fetchData = useCallback(async () => {
    setData((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const [conflictsResult, prsResult, hotmapResult, statusResult, decisionsResult, contextResult] = await Promise.allSettled([
        sendToDaemon<{ conflicts: ConflictAlert[]; data_age_seconds: number | null }>('get_conflicts', { repo }),
        sendToDaemon<{ prs: PullRequest[] }>('get_prs', { repo }),
        sendToDaemon<{ hotmap: HotZone[] }>('get_hotmap', { repo }),
        sendToDaemon<{ data_age_seconds: number | null }>('get_status', {}),
        sendToDaemon<{ decisions: Decision[] }>('get_harvested_decisions', { repo }),
        sendToDaemon<{ content: string }>('get_context', { repo, tier: 'standard' }),
      ]);

      const conflicts = conflictsResult.status === 'fulfilled' ? conflictsResult.value.conflicts : [];
      const prs = prsResult.status === 'fulfilled' ? prsResult.value.prs : [];
      const hotmap = hotmapResult.status === 'fulfilled' ? hotmapResult.value.hotmap : [];
      const decisions = decisionsResult.status === 'fulfilled' ? decisionsResult.value.decisions : [];
      const context = contextResult.status === 'fulfilled' ? contextResult.value.content : null;
      const dataAge =
        conflictsResult.status === 'fulfilled'
          ? conflictsResult.value.data_age_seconds
          : statusResult.status === 'fulfilled'
          ? statusResult.value.data_age_seconds
          : null;

      // Fetch activity from local git (doesn't need daemon)
      let activity: ActivityData | null = null;
      try {
        const { parseGitLog, parseGitBranches, getRepoStats } = await import('../../git/local-activity.js');
        const repoPath = process.cwd();
        const commits = parseGitLog(repoPath, 30, 50);
        const branches = parseGitBranches(repoPath);
        const stats = getRepoStats(repoPath);
        activity = { commits, branches, stats };
      } catch { /* git data is optional */ }

      setData({
        prs,
        conflicts,
        hotmap,
        decisions,
        context,
        activity,
        currentBranch: getCurrentBranch(),
        dataAge,
        loading: false,
        error: null,
        lastRefreshed: new Date(),
      });
    } catch (err) {
      setData((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [repo]);

  useEffect(() => { void fetchData(); }, [fetchData]);
  useEffect(() => {
    const t = setInterval(() => void fetchData(), refreshIntervalMs);
    return () => clearInterval(t);
  }, [fetchData, refreshIntervalMs]);

  return { ...data, refresh: fetchData };
}
