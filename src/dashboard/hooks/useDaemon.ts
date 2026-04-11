import { useState, useEffect, useCallback } from 'react';
import { execSync } from 'node:child_process';
import { sendToDaemon } from '../../mcp/daemon-client.js';
import type { ConflictAlert, PullRequest } from '../../types.js';

export interface HotZone {
  dir: string;
  pr_count: number;
  conflict_severity: string | null;
}

export interface DaemonData {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  hotmap: HotZone[];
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
    currentBranch: getCurrentBranch(),
    dataAge: null,
    loading: true,
    error: null,
    lastRefreshed: null,
  });

  const fetch = useCallback(async () => {
    setData((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const [conflictsResult, prsResult, hotmapResult, statusResult] = await Promise.allSettled([
        sendToDaemon<{ conflicts: ConflictAlert[]; data_age_seconds: number | null }>('get_conflicts', { repo }),
        sendToDaemon<{ prs: PullRequest[] }>('get_prs', { repo }),
        sendToDaemon<{ hotmap: HotZone[] }>('get_hotmap', { repo }),
        sendToDaemon<{ data_age_seconds: number | null }>('get_status', {}),
      ]);

      const conflicts = conflictsResult.status === 'fulfilled' ? conflictsResult.value.conflicts : [];
      const prs = prsResult.status === 'fulfilled' ? prsResult.value.prs : [];
      const hotmap = hotmapResult.status === 'fulfilled' ? hotmapResult.value.hotmap : [];
      const dataAge =
        conflictsResult.status === 'fulfilled'
          ? conflictsResult.value.data_age_seconds
          : statusResult.status === 'fulfilled'
          ? statusResult.value.data_age_seconds
          : null;

      setData((prev) => ({
        prs,
        conflicts,
        hotmap,
        currentBranch: getCurrentBranch(),
        dataAge,
        loading: false,
        error: null,
        lastRefreshed: new Date(),
      }));
    } catch (err) {
      setData((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [repo]);

  useEffect(() => { void fetch(); }, [fetch]);
  useEffect(() => {
    const t = setInterval(() => void fetch(), refreshIntervalMs);
    return () => clearInterval(t);
  }, [fetch, refreshIntervalMs]);

  return { ...data, refresh: fetch };
}
