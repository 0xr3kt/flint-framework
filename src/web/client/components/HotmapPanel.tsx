import React, { useState } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, GitPullRequest, History } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { ConflictSeverity, HotmapEntry } from '@/lib/types';

interface Props {
  hotmap: HotmapEntry[];
}

const SEVERITY_COLOR: Record<Exclude<ConflictSeverity, 'low'> | 'low' | 'none', string> = {
  critical: 'bg-red-500',
  high: 'bg-orange-500',
  medium: 'bg-yellow-500',
  low: 'bg-zinc-500',
  none: 'bg-cyan-500',
};

const AVATAR_COLORS = [
  'bg-cyan-700',
  'bg-orange-700',
  'bg-emerald-700',
  'bg-red-700',
  'bg-indigo-700',
  'bg-teal-700',
  'bg-fuchsia-700',
  'bg-sky-700',
];

function avatarColor(login: string): string {
  let hash = 0;
  for (let i = 0; i < login.length; i++) hash = (hash * 31 + login.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

function AvatarDot({ login }: { login: string }) {
  return (
    <div
      className={cn(
        'flex size-6 items-center justify-center rounded-full border border-zinc-950 text-[9px] font-semibold text-white',
        avatarColor(login),
      )}
      title={login}
    >
      {login.slice(0, 2).toUpperCase()}
    </div>
  );
}

function timeAgo(ts: number | null): string {
  if (!ts) return '—';
  const secs = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function SummaryTile({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/45 px-3 py-3">
      <p className="text-[11px] uppercase tracking-[0.18em] text-zinc-600">{label}</p>
      <p className="mt-2 text-lg font-semibold text-zinc-100">{value}</p>
    </div>
  );
}

function DirectoryRow({
  entry,
  maxScore,
}: {
  entry: HotmapEntry;
  maxScore: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const score = entry.pr_count * 4 + entry.commit_count_7d;
  const width = Math.max(14, Math.round((score / maxScore) * 100));
  const barColor = SEVERITY_COLOR[entry.conflict_severity ?? 'none'];

  return (
    <Card className="gap-0 overflow-hidden border border-zinc-800 bg-zinc-900/45 py-0">
      <CardContent className="px-4 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                className="inline-flex items-center gap-1 text-left"
              >
                {expanded ? (
                  <ChevronDown className="size-4 text-zinc-500" />
                ) : (
                  <ChevronRight className="size-4 text-zinc-500" />
                )}
                <span className="font-mono text-sm font-semibold text-zinc-100">{entry.dir}/</span>
              </button>
              {entry.conflict_severity && (
                <Badge
                  variant="outline"
                  className={cn(
                    'border px-2 py-0.5 text-[10px] uppercase',
                    entry.conflict_severity === 'critical'
                      ? 'border-red-800/60 bg-red-950/40 text-red-300'
                      : entry.conflict_severity === 'high'
                        ? 'border-orange-800/60 bg-orange-950/40 text-orange-300'
                        : entry.conflict_severity === 'medium'
                          ? 'border-yellow-800/60 bg-yellow-950/40 text-yellow-300'
                          : 'border-zinc-800 bg-zinc-900/70 text-zinc-500',
                  )}
                >
                  {entry.conflict_severity}
                </Badge>
              )}
            </div>

            <div className="mt-3 h-9 overflow-hidden rounded-xl bg-zinc-950">
              <div
                className={cn('relative h-full rounded-xl px-3 py-2 transition-all', barColor)}
                style={{ width: `${width}%` }}
              >
                <div className="absolute inset-y-0 left-3 flex items-center text-xs font-semibold text-black/80">
                  {score} intensity
                </div>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="border-cyan-800/50 bg-cyan-950/20 text-cyan-300">
                <GitPullRequest className="size-3" />
                {entry.pr_count} PR{entry.pr_count === 1 ? '' : 's'}
              </Badge>
              <Badge variant="outline" className="border-zinc-800 bg-zinc-950/70 text-zinc-300">
                <History className="size-3" />
                {entry.commit_count_7d} commits (7d)
              </Badge>
              <Badge variant="outline" className="border-zinc-800 bg-zinc-950/70 text-zinc-500">
                {entry.files.length} files
              </Badge>
            </div>
          </div>

          <div className="flex min-w-[160px] flex-col items-end gap-3">
            <div className="flex -space-x-1">
              {entry.active_authors.slice(0, 5).map((author) => (
                <AvatarDot key={`${entry.dir}-${author}`} login={author} />
              ))}
            </div>
            <span className="text-[11px] text-zinc-600">
              {entry.active_authors.length} active author{entry.active_authors.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        {expanded && (
          <div className="mt-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                Files In {entry.dir}
              </p>
              <span className="text-[11px] text-zinc-600">{entry.files.length} files</span>
            </div>
            <div className="space-y-1.5">
              {entry.files.map((file) => (
                <div
                  key={file.path}
                  className="grid gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-2 md:grid-cols-[minmax(0,1fr)_auto]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          'size-1.5 rounded-full',
                          file.has_conflict ? 'bg-orange-500' : 'bg-cyan-500',
                        )}
                      />
                      <span className="truncate font-mono text-xs text-zinc-300">{file.path}</span>
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-600">
                      {file.authors.join(', ') || 'unknown author'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="rounded-full bg-zinc-950 px-2 py-0.5 text-zinc-300">
                      {file.pr_count} PR
                    </span>
                    <span className="rounded-full bg-zinc-950 px-2 py-0.5 text-zinc-300">
                      {file.commit_count_7d} commits
                    </span>
                    <span className="rounded-full bg-zinc-950 px-2 py-0.5 text-zinc-500">
                      {timeAgo(file.last_changed)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function HotmapPanel({ hotmap }: Props) {
  if (hotmap.length === 0) {
    return (
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 px-6 py-12 text-center">
        <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-zinc-900">
          <FolderOpen className="size-5 text-zinc-500" />
        </div>
        <p className="mt-4 text-sm font-medium text-zinc-300">No file activity yet</p>
        <p className="mt-1 text-xs text-zinc-600">Waiting for daemon sync and local git activity.</p>
      </div>
    );
  }

  const maxScore = Math.max(...hotmap.map((entry) => entry.pr_count * 4 + entry.commit_count_7d), 1);
  const conflictedDirs = hotmap.filter((entry) => entry.conflict_severity).length;
  const totalCommits = hotmap.reduce((sum, entry) => sum + entry.commit_count_7d, 0);
  const hottestDir = hotmap[0]?.dir ?? '—';

  return (
    <div className="space-y-4">
      <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
        <SummaryTile label="Hot Directories" value={`${hotmap.length}`} />
        <SummaryTile label="Conflicted Zones" value={`${conflictedDirs}`} />
        <SummaryTile label="Commits (7d)" value={`${totalCommits}`} />
        <SummaryTile label="Hottest Path" value={hottestDir} />
      </div>

      <div className="space-y-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.24em] text-zinc-500">Directory Heat</p>
          <p className="mt-1 text-xs text-zinc-600">
            PR activity plus recent commits, sorted by the noisiest paths first.
          </p>
        </div>

        {hotmap.map((entry) => (
          <DirectoryRow key={entry.dir} entry={entry} maxScore={maxScore} />
        ))}
      </div>
    </div>
  );
}
