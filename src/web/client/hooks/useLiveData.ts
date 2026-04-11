import { useState, useEffect, useCallback } from 'react';
import type { PullRequest, ConflictAlert, DaemonStatus, HotmapEntry, HarvestedDecision } from '../lib/types';

export interface LiveData {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  hotmap: HotmapEntry[];
  decisions: HarvestedDecision[];
  status: DaemonStatus | null;
  connected: boolean;
  loading: boolean;
  lastUpdated: Date | null;
  refresh: () => void;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

export function useLiveData(repo: string): LiveData {
  const [prs, setPrs] = useState<PullRequest[]>([]);
  const [conflicts, setConflicts] = useState<ConflictAlert[]>([]);
  const [hotmap, setHotmap] = useState<HotmapEntry[]>([]);
  const [decisions, setDecisions] = useState<HarvestedDecision[]>([]);
  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [prsRes, conflictsRes, statusRes, hotmapRes, decisionsRes] = await Promise.allSettled([
        fetchJson<{ prs: PullRequest[] }>(`/api/prs?repo=${encodeURIComponent(repo)}`),
        fetchJson<{ conflicts: ConflictAlert[] }>(`/api/conflicts?repo=${encodeURIComponent(repo)}`),
        fetchJson<DaemonStatus>('/api/status'),
        fetchJson<{ hotmap: HotmapEntry[] }>(`/api/hotmap?repo=${encodeURIComponent(repo)}`),
        fetchJson<{ decisions: HarvestedDecision[] }>(`/api/decisions?repo=${encodeURIComponent(repo)}`),
      ]);
      if (prsRes.status === 'fulfilled') setPrs(prsRes.value.prs);
      if (conflictsRes.status === 'fulfilled') setConflicts(conflictsRes.value.conflicts);
      if (statusRes.status === 'fulfilled') setStatus(statusRes.value);
      if (hotmapRes.status === 'fulfilled') setHotmap(hotmapRes.value.hotmap);
      if (decisionsRes.status === 'fulfilled') setDecisions(decisionsRes.value.decisions);
      setLastUpdated(new Date());
    } finally {
      setLoading(false);
    }
  }, [repo]);

  // Initial fetch
  useEffect(() => { void fetchAll(); }, [fetchAll]);

  // WebSocket for live updates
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
      } catch { /* ignore parse errors */ }
    };

    return () => ws.close();
  }, []);

  return { prs, conflicts, hotmap, decisions, status, connected, loading, lastUpdated, refresh: fetchAll };
}
