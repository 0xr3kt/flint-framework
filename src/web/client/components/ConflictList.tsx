import React, { useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import type { ConflictAlert } from '@/lib/types';

interface Props {
  conflicts: ConflictAlert[];
}

type Severity = ConflictAlert['severity'];

const SEVERITY: Record<
  Severity,
  { label: string; dot: string; badgeClass: string; bar: string }
> = {
  critical: {
    label: 'CRITICAL',
    dot: 'bg-red-500',
    badgeClass: 'border-red-800/60 bg-red-950/50 text-red-400',
    bar: 'bg-red-600',
  },
  high: {
    label: 'HIGH',
    dot: 'bg-orange-500',
    badgeClass: 'border-orange-800/60 bg-orange-950/50 text-orange-400',
    bar: 'bg-orange-500',
  },
  medium: {
    label: 'MED',
    dot: 'bg-yellow-500',
    badgeClass: 'border-yellow-800/60 bg-yellow-950/50 text-yellow-400',
    bar: 'bg-yellow-500',
  },
  low: {
    label: 'LOW',
    dot: 'bg-zinc-500',
    badgeClass: 'border-border bg-muted text-muted-foreground',
    bar: 'bg-zinc-600',
  },
};

function timeAgo(ts: number): string {
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function parseField(raw: string | string[]): string[] {
  if (Array.isArray(raw)) return raw;
  try { return JSON.parse(raw) as string[]; } catch { return []; }
}

function ConflictRow({ conflict }: { conflict: ConflictAlert }) {
  const [expanded, setExpanded] = useState(false);
  const cfg = SEVERITY[conflict.severity];
  const files = parseField(conflict.shared_files);
  const reasons = conflict.reasons ? parseField(conflict.reasons) : [];

  return (
    <Card
      className={cn(
        'cursor-pointer gap-0 overflow-hidden rounded-lg py-0 transition-colors hover:bg-accent/20',
        expanded && 'bg-accent/10'
      )}
      onClick={() => setExpanded((v) => !v)}
    >
      <CardContent className="flex items-center gap-3 px-3 py-3">
        {/* Severity */}
        <div className="flex flex-shrink-0 items-center gap-2">
          <div className={cn('size-2 rounded-full', cfg.dot)} />
          <Badge
            variant="outline"
            className={cn('px-1.5 py-0 text-[10px] font-bold', cfg.badgeClass)}
          >
            {cfg.label}
          </Badge>
        </div>

        {/* Authors + branches */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-sm font-medium text-foreground">
              @{conflict.author_a}
            </span>
            <svg
              className="size-3 flex-shrink-0 text-muted-foreground"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"
              />
            </svg>
            <span className="text-sm font-medium text-foreground">
              @{conflict.author_b}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1">
            <span className="font-mono text-xs text-muted-foreground">
              {conflict.branch_a}
            </span>
            <span className="text-xs text-muted-foreground/50">vs</span>
            <span className="font-mono text-xs text-muted-foreground">
              {conflict.branch_b}
            </span>
          </div>
        </div>

        {/* Meta */}
        <div className="flex flex-shrink-0 flex-col items-end gap-1">
          <span className="text-xs text-muted-foreground">
            {files.length} file{files.length !== 1 ? 's' : ''}
          </span>
          <span className="text-xs text-muted-foreground/60">
            {timeAgo(conflict.detected_at)}
          </span>
        </div>

        {/* Chevron */}
        <svg
          className={cn(
            'size-4 flex-shrink-0 text-muted-foreground/50 transition-transform duration-200',
            expanded && 'rotate-180'
          )}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </CardContent>

      {expanded && (
        <>
          <Separator />
          <CardContent className="px-3 py-3">
            <p className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
              Contested files
            </p>
            <div className="space-y-1">
              {files.map((f) => (
                <div key={f} className="flex items-center gap-2">
                  <div
                    className={cn(
                      'h-4 w-1 flex-shrink-0 rounded-sm',
                      cfg.bar
                    )}
                  />
                  <span className="font-mono text-xs text-foreground/80">
                    {f}
                  </span>
                </div>
              ))}
            </div>

            {reasons.length > 0 && (
              <div className="mt-3 border-t border-border pt-3">
                <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                  Why
                </p>
                <ul className="space-y-1">
                  {reasons.map((r, i) => (
                    <li key={i} className="flex items-start gap-2 text-xs text-muted-foreground/80">
                      <span className="mt-1 block size-1 flex-shrink-0 rounded-full bg-muted-foreground/40" />
                      {r}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="mt-3 grid grid-cols-2 gap-4 border-t border-border pt-3">
              <div>
                <p className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground/60">
                  PR #{conflict.pr_number_a}
                </p>
                <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                  {conflict.branch_a}
                </p>
              </div>
              <div>
                <p className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground/60">
                  PR #{conflict.pr_number_b}
                </p>
                <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                  {conflict.branch_b}
                </p>
              </div>
            </div>
          </CardContent>
        </>
      )}
    </Card>
  );
}

export function ConflictList({ conflicts }: Props) {
  const sorted = [...conflicts].sort((a, b) => {
    const order: Record<Severity, number> = {
      critical: 0,
      high: 1,
      medium: 2,
      low: 3,
    };
    return order[a.severity] - order[b.severity];
  });

  const counts = (
    ['critical', 'high', 'medium', 'low'] as Severity[]
  ).map((s) => ({ severity: s, count: conflicts.filter((c) => c.severity === s).length }));

  if (conflicts.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
        <svg
          className="mb-3 size-8 opacity-30"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.5}
            d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        <p className="text-sm">No conflicts detected</p>
        <p className="mt-1 text-xs opacity-60">
          All open PRs are touching different files
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Summary row */}
      <div className="flex flex-wrap items-center gap-1.5">
        {counts.map(
          ({ severity, count }) =>
            count > 0 && (
              <Badge
                key={severity}
                variant={severity === 'critical' ? 'destructive' : 'outline'}
                className={cn(
                  severity !== 'critical' && SEVERITY[severity].badgeClass
                )}
              >
                {count} {severity}
              </Badge>
            )
        )}
        <span className="ml-auto text-xs text-muted-foreground/50">
          click to expand
        </span>
      </div>

      {/* Conflict rows */}
      <div className="space-y-2">
        {sorted.map((c) => (
          <ConflictRow key={c.id} conflict={c} />
        ))}
      </div>
    </div>
  );
}
