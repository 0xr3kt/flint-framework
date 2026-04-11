import React, { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { GitBranch, GitCommit as GitCommitIcon, ChevronDown, ChevronRight, FolderOpen } from 'lucide-react';

interface CommitFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R';
}

interface Commit {
  hash: string;
  short_hash: string;
  author_name: string;
  author_email: string;
  timestamp: number;
  message: string;
  branch: string;
  files: CommitFile[];
}

interface Branch {
  name: string;
  head_sha: string;
  last_commit_at: number;
  author: string;
  is_current: boolean;
  ahead: number;
  behind: number;
}

interface Stats {
  total_commits_30d: number;
  contributors_30d: string[];
  most_active_dirs: Array<{ dir: string; commit_count: number }>;
}

interface ActivityData {
  commits: Commit[];
  branches: Branch[];
  stats: Stats;
}

function timeAgo(ts: number): string {
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  const days = Math.floor(secs / 86400);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

function dayLabel(ts: number): string {
  const now = new Date();
  const date = new Date(ts * 1000);
  const diffDays = Math.floor((now.getTime() - date.getTime()) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return 'This Week';
  if (diffDays < 30) return 'This Month';
  return 'Older';
}

const STATUS_CLR: Record<string, string> = {
  A: 'text-emerald-400',
  M: 'text-cyan-400',
  D: 'text-red-400',
  R: 'text-yellow-400',
};

const STATUS_LABEL: Record<string, string> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed' };

function avatarColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  const colors = ['#06b6d4', '#8b5cf6', '#f97316', '#10b981', '#ec4899', '#eab308', '#6366f1'];
  return colors[Math.abs(hash) % colors.length]!;
}

function CommitCard({ commit }: { commit: Commit }) {
  const [expanded, setExpanded] = useState(false);
  const isRecent = (Date.now() / 1000 - commit.timestamp) < 86400;

  return (
    <div className="group rounded-lg border border-zinc-800/60 bg-zinc-900/40 px-3.5 py-3 transition-colors hover:border-zinc-700/60">
      <div className="flex items-start gap-3">
        {/* Dot indicator */}
        <div className={cn('mt-1.5 size-2 rounded-full flex-shrink-0', isRecent ? 'bg-emerald-400' : 'bg-zinc-600')} />

        <div className="min-w-0 flex-1">
          {/* Message + time */}
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-medium text-zinc-200 leading-snug">{commit.message}</p>
            <span className="flex-shrink-0 text-[10px] text-zinc-600">{timeAgo(commit.timestamp)}</span>
          </div>

          {/* Author + branch + hash */}
          <div className="mt-1 flex items-center gap-2 text-[11px]">
            <div className="flex items-center gap-1">
              <div
                className="flex size-4 items-center justify-center rounded-full text-[8px] font-bold text-white"
                style={{ backgroundColor: avatarColor(commit.author_name) }}
              >
                {commit.author_name[0]?.toUpperCase()}
              </div>
              <span className="text-zinc-500">@{commit.author_name}</span>
            </div>
            <span className="text-zinc-700">·</span>
            <span className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">{commit.branch}</span>
            <span className="text-zinc-700">·</span>
            <span className="font-mono text-zinc-600">{commit.short_hash}</span>
          </div>

          {/* Files */}
          {commit.files.length > 0 && (
            <div className="mt-2">
              <button
                onClick={() => setExpanded(!expanded)}
                className="flex items-center gap-1 text-[10px] text-zinc-500 hover:text-zinc-300"
              >
                {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                {commit.files.length} file{commit.files.length !== 1 ? 's' : ''} changed
              </button>
              {expanded && (
                <div className="mt-1.5 space-y-0.5 pl-4">
                  {commit.files.slice(0, 15).map((f, i) => (
                    <div key={i} className="flex items-center gap-2 font-mono text-[10px]">
                      <span className={cn('w-1 uppercase', STATUS_CLR[f.status])}>{f.status}</span>
                      <span className="text-zinc-500 truncate">{f.path}</span>
                    </div>
                  ))}
                  {commit.files.length > 15 && (
                    <span className="text-[10px] text-zinc-600">+{commit.files.length - 15} more</span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function ActivityPanel({ repo }: { repo: string }) {
  const [data, setData] = useState<ActivityData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    fetch(`/api/activity?days=30`)
      .then(r => r.json())
      .then((d: ActivityData) => { setData(d); setLoading(false); })
      .catch(() => setLoading(false));
  }, [repo]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="flex flex-col items-center gap-3">
          <div className="size-5 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
          <span className="text-xs text-zinc-500">Loading git activity...</span>
        </div>
      </div>
    );
  }

  if (!data) return <p className="py-10 text-center text-xs text-zinc-600">Could not load git activity</p>;

  // Group commits by day
  const groups = new Map<string, Commit[]>();
  for (const c of data.commits) {
    const label = dayLabel(c.timestamp);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(c);
  }

  const maxDirCommits = Math.max(...data.stats.most_active_dirs.map(d => d.commit_count), 1);

  return (
    <div className="space-y-6">
      {/* Stats row */}
      <div className="flex items-center gap-4">
        <div className="rounded-lg border border-zinc-800/60 bg-zinc-900/40 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wider text-zinc-600">Commits (30d)</p>
          <p className="text-lg font-semibold text-zinc-200">{data.stats.total_commits_30d}</p>
        </div>
        <div className="rounded-lg border border-zinc-800/60 bg-zinc-900/40 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wider text-zinc-600">Contributors</p>
          <p className="text-lg font-semibold text-zinc-200">{data.stats.contributors_30d.length}</p>
        </div>
        <div className="rounded-lg border border-zinc-800/60 bg-zinc-900/40 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wider text-zinc-600">Branches</p>
          <p className="text-lg font-semibold text-zinc-200">{data.branches.length}</p>
        </div>
      </div>

      {/* Branches */}
      <div>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
          <GitBranch className="size-3.5" />
          Branches ({data.branches.length})
        </h3>
        <div className="space-y-1">
          {data.branches.slice(0, 10).map(b => (
            <div key={b.name} className="flex items-center justify-between rounded-md border border-zinc-800/40 bg-zinc-900/30 px-3 py-2">
              <div className="flex items-center gap-2">
                <span className={cn('size-1.5 rounded-full', b.is_current ? 'bg-emerald-400' : 'bg-zinc-600')} />
                <span className={cn('font-mono text-xs', b.is_current ? 'text-emerald-300 font-medium' : 'text-zinc-400')}>{b.name}</span>
                {b.is_current && <span className="text-[9px] text-emerald-600">current</span>}
              </div>
              <div className="flex items-center gap-2 text-[10px]">
                {b.ahead > 0 && <span className="text-cyan-500">{b.ahead} ahead</span>}
                {b.behind > 0 && <span className="text-orange-500">{b.behind} behind</span>}
                {b.ahead === 0 && b.behind === 0 && !b.is_current && <span className="text-zinc-700">up to date</span>}
                <span className="text-zinc-700">{timeAgo(b.last_commit_at)}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Active directories */}
      <div>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
          <FolderOpen className="size-3.5" />
          Most Active Directories (30d)
        </h3>
        <div className="space-y-1.5">
          {data.stats.most_active_dirs.slice(0, 8).map(d => (
            <div key={d.dir} className="flex items-center justify-between">
              <span className="font-mono text-xs text-zinc-300">{d.dir}</span>
              <div className="flex items-center gap-2">
                <div className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className="h-full rounded-full bg-cyan-600"
                    style={{ width: `${(d.commit_count / maxDirCommits) * 100}%` }}
                  />
                </div>
                <span className="w-12 text-right font-mono text-[10px] text-zinc-500">{d.commit_count} commits</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Commit timeline */}
      <div>
        <h3 className="mb-3 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
          <GitCommitIcon className="size-3.5" />
          Commit Timeline
        </h3>
        {[...groups.entries()].map(([label, commits]) => (
          <div key={label} className="mb-4">
            <p className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-zinc-600">{label}</p>
            <div className="space-y-1.5">
              {commits.map(c => <CommitCard key={c.hash} commit={c} />)}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
