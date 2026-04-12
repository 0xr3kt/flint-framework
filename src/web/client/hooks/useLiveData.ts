import { useState, useEffect, useCallback } from 'react';
import type {
  PullRequest,
  ConflictAlert,
  DaemonStatus,
  HotmapEntry,
  HarvestedDecision,
  GitActivityData,
  RecentFileActivity,
  DecisionAction,
  ConflictSeverity,
  HotmapFileActivity,
} from '../lib/types';

export interface LiveData {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  hotmap: HotmapEntry[];
  decisions: HarvestedDecision[];
  activity: GitActivityData | null;
  recentFiles: RecentFileActivity[];
  status: DaemonStatus | null;
  connected: boolean;
  loading: boolean;
  lastUpdated: Date | null;
  refresh: () => void;
  updateDecisionStatus: (id: string, action: DecisionAction) => Promise<void>;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function compareSeverity(a: ConflictSeverity | null, b: ConflictSeverity | null): number {
  const order: Record<ConflictSeverity, number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
  };

  return (a ? order[a] : 0) - (b ? order[b] : 0);
}

function strongestSeverity(
  a: ConflictSeverity | null,
  b: ConflictSeverity | null,
): ConflictSeverity | null {
  if (!a) return b;
  if (!b) return a;
  return compareSeverity(a, b) >= 0 ? a : b;
}

function normalizeDir(path: string): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return '.';
  if (parts.length === 1) return parts[0]!;
  return parts.slice(0, 2).join('/');
}

function pathInDir(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function sortDecisions(decisions: HarvestedDecision[]): HarvestedDecision[] {
  return [...decisions].sort((a, b) => {
    if (a.accepted !== b.accepted) return a.accepted - b.accepted;
    return b.detected_at - a.detected_at;
  });
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

function mergeHotmapData(
  rawHotmap: Array<Pick<HotmapEntry, 'dir' | 'pr_count' | 'conflict_severity'>>,
  prs: PullRequest[],
  conflicts: ConflictAlert[],
  activity: GitActivityData | null,
  recentFiles: RecentFileActivity[],
): HotmapEntry[] {
  const rawByDir = new Map(rawHotmap.map((entry) => [entry.dir, entry]));
  const activityByDir = new Map(
    (activity?.stats.most_active_dirs ?? []).map((entry) => [entry.dir, entry.commit_count]),
  );

  const conflictSeverityByFile = new Map<string, ConflictSeverity>();
  for (const conflict of conflicts) {
    for (const file of conflict.shared_files) {
      conflictSeverityByFile.set(
        file,
        strongestSeverity(conflictSeverityByFile.get(file) ?? null, conflict.severity) ?? conflict.severity,
      );
    }
  }

  const dirs = new Set<string>(rawHotmap.map((entry) => entry.dir));
  for (const entry of activity?.stats.most_active_dirs ?? []) dirs.add(entry.dir);
  for (const file of recentFiles) dirs.add(normalizeDir(file.path));
  for (const pr of prs) {
    for (const file of pr.files_touched ?? []) dirs.add(normalizeDir(file));
  }

  const entries: HotmapEntry[] = [];

  for (const dir of dirs) {
    const fileMap = new Map<
      string,
      {
        prIds: Set<number>;
        authors: Set<string>;
        commit_count_7d: number;
        last_changed: number | null;
        has_conflict: boolean;
      }
    >();
    const prIds = new Set<number>();

    for (const recentFile of recentFiles) {
      if (!pathInDir(recentFile.path, dir)) continue;
      const current = fileMap.get(recentFile.path) ?? {
        prIds: new Set<number>(),
        authors: new Set<string>(),
        commit_count_7d: 0,
        last_changed: null,
        has_conflict: false,
      };
      current.commit_count_7d += recentFile.commit_count;
      current.last_changed = Math.max(current.last_changed ?? 0, recentFile.last_changed);
      for (const author of recentFile.authors) current.authors.add(author);
      current.has_conflict = current.has_conflict || conflictSeverityByFile.has(recentFile.path);
      fileMap.set(recentFile.path, current);
    }

    for (const pr of prs) {
      for (const filePath of pr.files_touched ?? []) {
        if (!pathInDir(filePath, dir)) continue;
        const current = fileMap.get(filePath) ?? {
          prIds: new Set<number>(),
          authors: new Set<string>(),
          commit_count_7d: 0,
          last_changed: null,
          has_conflict: false,
        };
        current.prIds.add(pr.pr_number);
        current.authors.add(pr.author_login);
        current.has_conflict = current.has_conflict || conflictSeverityByFile.has(filePath);
        fileMap.set(filePath, current);
        prIds.add(pr.pr_number);
      }
    }

    const files: HotmapFileActivity[] = [...fileMap.entries()]
      .map(([path, data]) => ({
        path,
        pr_count: data.prIds.size,
        commit_count_7d: data.commit_count_7d,
        last_changed: data.last_changed,
        authors: [...data.authors].sort(),
        has_conflict: data.has_conflict,
      }))
      .sort((a, b) => {
        const scoreA = a.pr_count * 4 + a.commit_count_7d;
        const scoreB = b.pr_count * 4 + b.commit_count_7d;
        if (scoreA !== scoreB) return scoreB - scoreA;
        return a.path.localeCompare(b.path);
      });

    let conflictSeverity = rawByDir.get(dir)?.conflict_severity ?? null;
    for (const file of files) {
      conflictSeverity = strongestSeverity(
        conflictSeverity,
        conflictSeverityByFile.get(file.path) ?? null,
      );
    }

    const derivedCommitCount = files.reduce((sum, file) => sum + file.commit_count_7d, 0);
    const commitCount7d = derivedCommitCount > 0 ? derivedCommitCount : activityByDir.get(dir) ?? 0;
    const prCount = Math.max(rawByDir.get(dir)?.pr_count ?? 0, prIds.size);
    const activeAuthors = uniqueStrings(files.flatMap((file) => file.authors)).slice(0, 6);

    if (prCount === 0 && commitCount7d === 0 && !conflictSeverity) continue;

    entries.push({
      dir,
      pr_count: prCount,
      conflict_severity: conflictSeverity,
      commit_count_7d: commitCount7d,
      active_authors: activeAuthors,
      files,
    });
  }

  return entries.sort((a, b) => {
    const severityDelta = compareSeverity(b.conflict_severity, a.conflict_severity);
    if (severityDelta !== 0) return severityDelta;

    const scoreA = a.pr_count * 4 + a.commit_count_7d;
    const scoreB = b.pr_count * 4 + b.commit_count_7d;
    if (scoreA !== scoreB) return scoreB - scoreA;

    return a.dir.localeCompare(b.dir);
  });
}

export function useLiveData(repo: string): LiveData {
  const [prs, setPrs] = useState<PullRequest[]>([]);
  const [conflicts, setConflicts] = useState<ConflictAlert[]>([]);
  const [rawHotmap, setRawHotmap] = useState<Array<Pick<HotmapEntry, 'dir' | 'pr_count' | 'conflict_severity'>>>([]);
  const [hotmap, setHotmap] = useState<HotmapEntry[]>([]);
  const [decisions, setDecisions] = useState<HarvestedDecision[]>([]);
  const [activity, setActivity] = useState<GitActivityData | null>(null);
  const [recentFiles, setRecentFiles] = useState<RecentFileActivity[]>([]);
  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const fetchAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [
          prsRes,
          conflictsRes,
          statusRes,
          hotmapRes,
          decisionsRes,
          activityRes,
          recentFilesRes,
        ] = await Promise.allSettled([
          fetchJson<{ prs: PullRequest[] }>(`/api/prs?repo=${encodeURIComponent(repo)}`),
          fetchJson<{ conflicts: ConflictAlert[] }>(`/api/conflicts?repo=${encodeURIComponent(repo)}`),
          fetchJson<DaemonStatus>('/api/status'),
          fetchJson<{ hotmap: Array<Pick<HotmapEntry, 'dir' | 'pr_count' | 'conflict_severity'>> }>(
            `/api/hotmap?repo=${encodeURIComponent(repo)}`,
          ),
          fetchJson<{ decisions: HarvestedDecision[] }>(`/api/decisions?repo=${encodeURIComponent(repo)}`),
          fetchJson<GitActivityData>('/api/activity?days=7'),
          fetchJson<{ files: RecentFileActivity[] }>('/api/activity/recent-files?days=7'),
        ]);

        if (prsRes.status === 'fulfilled') setPrs(prsRes.value.prs);
        if (conflictsRes.status === 'fulfilled') setConflicts(conflictsRes.value.conflicts);
        if (statusRes.status === 'fulfilled') setStatus(statusRes.value);
        if (hotmapRes.status === 'fulfilled') setRawHotmap(hotmapRes.value.hotmap);
        if (decisionsRes.status === 'fulfilled') setDecisions(sortDecisions(decisionsRes.value.decisions));
        if (activityRes.status === 'fulfilled') setActivity(activityRes.value);
        if (recentFilesRes.status === 'fulfilled') setRecentFiles(recentFilesRes.value.files);

        setLastUpdated(new Date());
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [repo],
  );

  useEffect(() => {
    setHotmap(mergeHotmapData(rawHotmap, prs, conflicts, activity, recentFiles));
  }, [rawHotmap, prs, conflicts, activity, recentFiles]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    const ws = new WebSocket(`${proto}//${host}/ws`);

    ws.onopen = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onerror = () => setConnected(false);

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data as string) as { type: string; payload: unknown };
        if (msg.type === 'prs') setPrs((msg.payload as { prs: PullRequest[] }).prs);
        if (msg.type === 'conflicts') setConflicts((msg.payload as { conflicts: ConflictAlert[] }).conflicts);
        if (msg.type === 'status') setStatus(msg.payload as DaemonStatus);
        setLastUpdated(new Date());
        void fetchAll(true);
      } catch {
        /* ignore parse errors */
      }
    };

    return () => ws.close();
  }, [fetchAll]);

  const updateDecisionStatus = useCallback(
    async (id: string, action: DecisionAction) => {
      const snapshot = decisions;

      setDecisions((current) =>
        sortDecisions(
          current.flatMap((decision) => {
            if (decision.id !== id) return [decision];
            if (action === 'dismiss') return [];
            return [{ ...decision, accepted: 1 }];
          }),
        ),
      );

      try {
        const result = await fetchJson<{ decision: HarvestedDecision }>(`/api/decisions/${encodeURIComponent(id)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });

        setDecisions((current) =>
          sortDecisions(
            current.flatMap((decision) => {
              if (decision.id !== id) return [decision];
              if (result.decision.accepted === -1) return [];
              return [result.decision];
            }),
          ),
        );
      } catch (error) {
        setDecisions(snapshot);
        throw error;
      }
    },
    [decisions],
  );

  return {
    prs,
    conflicts,
    hotmap,
    decisions,
    activity,
    recentFiles,
    status,
    connected,
    loading,
    lastUpdated,
    refresh: () => {
      void fetchAll();
    },
    updateDecisionStatus,
  };
}
