import React from 'react';
import { CheckCircle2, GitCompareArrows, ShieldAlert } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import type { ConflictAlert, ConflictSeverity } from '@/lib/types';

interface Props {
  conflicts: ConflictAlert[];
}

const SEVERITY: Record<
  ConflictSeverity,
  {
    label: string;
    dot: string;
    badgeClass: string;
    borderClass: string;
    panelClass: string;
    actionClass: string;
  }
> = {
  critical: {
    label: 'CRITICAL',
    dot: 'bg-red-500',
    badgeClass: 'border-red-800/60 bg-red-950/60 text-red-300',
    borderClass: 'border-red-800/50',
    panelClass: 'bg-red-950/12',
    actionClass: 'border-red-800/40 bg-red-950/30 text-red-200',
  },
  high: {
    label: 'HIGH',
    dot: 'bg-orange-500',
    badgeClass: 'border-orange-800/60 bg-orange-950/60 text-orange-300',
    borderClass: 'border-orange-800/50',
    panelClass: 'bg-orange-950/12',
    actionClass: 'border-orange-800/40 bg-orange-950/30 text-orange-200',
  },
  medium: {
    label: 'MEDIUM',
    dot: 'bg-yellow-500',
    badgeClass: 'border-yellow-800/60 bg-yellow-950/60 text-yellow-300',
    borderClass: 'border-yellow-800/50',
    panelClass: 'bg-yellow-950/10',
    actionClass: 'border-yellow-800/40 bg-yellow-950/30 text-yellow-200',
  },
  low: {
    label: 'LOW',
    dot: 'bg-zinc-500',
    badgeClass: 'border-zinc-800 bg-zinc-900/80 text-zinc-400',
    borderClass: 'border-zinc-800',
    panelClass: 'bg-zinc-900/50',
    actionClass: 'border-zinc-800 bg-zinc-900/70 text-zinc-300',
  },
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

function Avatar({ login }: { login: string }) {
  const initials = login.slice(0, 2).toUpperCase();
  return (
    <div
      className={cn(
        'flex size-8 flex-shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white',
        avatarColor(login),
      )}
    >
      {initials}
    </div>
  );
}

function timeAgo(ts: number): string {
  const secs = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function recommendedAction(conflict: ConflictAlert): string {
  const reasonText = (conflict.reasons ?? []).join(' ').toLowerCase();
  const mergeReady = reasonText.includes('approved') || reasonText.includes('passing ci');
  const hasDraft = reasonText.includes('draft');

  switch (conflict.severity) {
    case 'critical':
      return mergeReady
        ? 'Coordinate immediately — both PRs look merge-ready and will block each other.'
        : 'Coordinate immediately — shared files and timing make this a likely merge blocker.';
    case 'high':
      return hasDraft
        ? 'Review shared files before merge — one side is still draft, but overlap is real.'
        : 'Review shared files before merging either PR.';
    case 'medium':
      return 'Heads up — monitor these files and recheck before review or merge.';
    default:
      return hasDraft
        ? 'Low risk for now — one side is draft, but keep an eye on the shared paths.'
        : 'Low risk — shared paths exist, but timing suggests this can wait.';
  }
}

function SummaryDot({
  severity,
  count,
}: {
  severity: ConflictSeverity;
  count: number;
}) {
  if (count === 0) return null;

  return (
    <div className="inline-flex items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900/70 px-3 py-1 text-xs text-zinc-400">
      <span className={cn('size-2 rounded-full', SEVERITY[severity].dot)} />
      <span>
        {count} {severity}
      </span>
    </div>
  );
}

function ConflictCard({ conflict }: { conflict: ConflictAlert }) {
  const config = SEVERITY[conflict.severity];

  return (
    <Card
      className={cn(
        'gap-0 overflow-hidden border py-0',
        config.borderClass,
        config.panelClass,
      )}
    >
      <CardContent className="px-4 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className={cn('px-2.5 py-1 text-[11px] font-bold tracking-[0.16em]', config.badgeClass)}>
                {config.label}
              </Badge>
              <span className="text-[11px] uppercase tracking-[0.18em] text-zinc-600">
                Detected {timeAgo(conflict.detected_at)}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <Avatar login={conflict.author_a} />
                <span className="text-sm font-semibold text-zinc-100">@{conflict.author_a}</span>
              </div>
              <GitCompareArrows className="size-4 text-zinc-600" />
              <div className="flex items-center gap-2">
                <Avatar login={conflict.author_b} />
                <span className="text-sm font-semibold text-zinc-100">@{conflict.author_b}</span>
              </div>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span className="rounded bg-zinc-950/80 px-2 py-1 font-mono text-zinc-300">{conflict.branch_a}</span>
              <span>vs</span>
              <span className="rounded bg-zinc-950/80 px-2 py-1 font-mono text-zinc-300">{conflict.branch_b}</span>
              <span className="text-zinc-700">·</span>
              <span className="font-mono text-cyan-400">PR #{conflict.pr_number_a}</span>
              <span className="text-zinc-700">↔</span>
              <span className="font-mono text-cyan-400">PR #{conflict.pr_number_b}</span>
            </div>
          </div>
        </div>

        <Separator className="my-4 bg-zinc-800/80" />

        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
              Shared Files
            </p>
            <div className="space-y-1.5">
              {conflict.shared_files.map((file) => (
                <div
                  key={file}
                  className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 font-mono text-xs text-zinc-300"
                >
                  {file}
                </div>
              ))}
            </div>
          </div>

          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
              Why This Matters
            </p>
            <ul className="space-y-2">
              {(conflict.reasons ?? []).map((reason, index) => (
                <li key={`${conflict.id}-${index}`} className="flex items-start gap-2 text-sm text-zinc-300">
                  <span className={cn('mt-1.5 size-1.5 rounded-full', config.dot)} />
                  <span>{reason}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className={cn('mt-4 rounded-xl border px-3 py-3', config.actionClass)}>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em]">Recommended Action</p>
          <p className="mt-1 text-sm">{recommendedAction(conflict)}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function EmptyState() {
  return (
    <div className="rounded-2xl border border-emerald-800/30 bg-emerald-950/10 px-6 py-10 text-center">
      <div className="mx-auto flex size-14 items-center justify-center rounded-full bg-emerald-950/40">
        <CheckCircle2 className="size-7 text-emerald-400" />
      </div>
      <p className="mt-4 text-base font-semibold text-emerald-300">No conflicts detected</p>
      <p className="mt-1 text-sm text-zinc-500">All PRs touch different files right now.</p>

      <div className="mx-auto mt-6 max-w-md rounded-xl border border-zinc-800 bg-zinc-950/80 px-4 py-4">
        <div className="flex items-center justify-between text-[11px] uppercase tracking-[0.18em] text-zinc-600">
          <span>PR lanes</span>
          <span>non-overlapping</span>
        </div>
        <div className="mt-4 space-y-3">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex items-center gap-3">
              <span className="size-2 rounded-full bg-emerald-500" />
              <div className="h-2 flex-1 rounded-full bg-zinc-900">
                <div
                  className="h-full rounded-full bg-cyan-500/70"
                  style={{ width: `${55 + row * 10}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ConflictList({ conflicts }: Props) {
  const sorted = [...conflicts].sort((a, b) => {
    const severityDelta = ['critical', 'high', 'medium', 'low'].indexOf(a.severity)
      - ['critical', 'high', 'medium', 'low'].indexOf(b.severity);
    if (severityDelta !== 0) return severityDelta;
    return b.detected_at - a.detected_at;
  });

  const counts = {
    critical: conflicts.filter((conflict) => conflict.severity === 'critical').length,
    high: conflicts.filter((conflict) => conflict.severity === 'high').length,
    medium: conflicts.filter((conflict) => conflict.severity === 'medium').length,
    low: conflicts.filter((conflict) => conflict.severity === 'low').length,
  };

  if (conflicts.length === 0) {
    return <EmptyState />;
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/45 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-zinc-500">
            <ShieldAlert className="size-3.5" />
            <span>Severity Mix</span>
          </div>
          <SummaryDot severity="critical" count={counts.critical} />
          <SummaryDot severity="high" count={counts.high} />
          <SummaryDot severity="medium" count={counts.medium} />
          <SummaryDot severity="low" count={counts.low} />
        </div>
      </div>

      <div className="space-y-3">
        {sorted.map((conflict) => (
          <ConflictCard key={conflict.id} conflict={conflict} />
        ))}
      </div>
    </div>
  );
}
