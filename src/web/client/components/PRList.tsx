import React from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { PullRequest, ConflictAlert } from '@/lib/types';

interface Props {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
}

function timeAgo(ts: number | null): string {
  if (!ts) return '—';
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

const AVATAR_COLORS = [
  'bg-violet-700',
  'bg-cyan-700',
  'bg-emerald-700',
  'bg-orange-700',
  'bg-rose-700',
  'bg-indigo-700',
  'bg-teal-700',
  'bg-fuchsia-700',
];

function avatarColor(login: string): string {
  let hash = 0;
  for (let i = 0; i < login.length; i++) {
    hash = (hash * 31 + login.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

function Avatar({ login }: { login: string }) {
  const initials = login.slice(0, 2).toUpperCase();
  return (
    <div
      className={cn(
        'flex size-7 flex-shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white',
        avatarColor(login)
      )}
    >
      {initials}
    </div>
  );
}

function ActivityBar({ score }: { score: number }) {
  const pct = Math.round(Math.min(1, Math.max(0, score)) * 100);
  const barColor =
    pct > 70
      ? 'bg-emerald-500'
      : pct > 30
        ? 'bg-yellow-500'
        : 'bg-muted-foreground/40';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex items-center gap-1.5 cursor-default">
          <div className="h-1 w-14 overflow-hidden rounded-full bg-muted">
            <div
              className={cn('h-full rounded-full transition-all', barColor)}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="font-mono text-[11px] text-muted-foreground">
            {pct}%
          </span>
        </div>
      </TooltipTrigger>
      <TooltipContent>Activity score: {pct}%</TooltipContent>
    </Tooltip>
  );
}

interface PRCardProps {
  pr: PullRequest;
  hasConflict: boolean;
  dim?: boolean;
}

function PRCard({ pr, hasConflict, dim }: PRCardProps) {
  return (
    <Card
      className={cn(
        'gap-0 rounded-lg border-l-2 py-0 transition-colors',
        hasConflict
          ? 'border-l-orange-500 border-border bg-orange-950/10 hover:bg-orange-950/20'
          : 'border-l-border bg-card hover:bg-accent/30',
        dim && 'opacity-50'
      )}
    >
      <CardContent className="flex items-center gap-3 px-3 py-2.5">
        <Avatar login={pr.author_login} />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="truncate text-sm font-medium text-foreground cursor-default">
                  {pr.title}
                </span>
              </TooltipTrigger>
              <TooltipContent>{pr.title}</TooltipContent>
            </Tooltip>
            {pr.is_draft === 1 && (
              <Badge
                variant="outline"
                className="flex-shrink-0 border-zinc-700/60 bg-zinc-900/40 text-zinc-400 text-[10px] px-1.5 py-0"
              >
                DRAFT
              </Badge>
            )}
            {hasConflict && (
              <Badge
                variant="outline"
                className="flex-shrink-0 border-orange-700/60 bg-orange-950/40 text-orange-400 text-[10px] px-1.5 py-0"
              >
                CONFLICT
              </Badge>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">
              @{pr.author_login}
            </span>
            <span className="text-muted-foreground/40">·</span>
            <span className="font-mono text-xs text-muted-foreground">
              {pr.head_branch}
            </span>
            <span className="text-muted-foreground/40">→</span>
            <span className="font-mono text-xs text-muted-foreground/60">
              {pr.base_branch}
            </span>
            <span className="text-muted-foreground/40">·</span>
            <span className="font-mono text-xs text-muted-foreground/60">
              #{pr.pr_number}
            </span>
            {pr.ci_status && (
              <>
                <span className="text-muted-foreground/40">·</span>
                <span className={cn(
                  'text-[10px] font-medium',
                  pr.ci_status === 'success' ? 'text-emerald-500' :
                  pr.ci_status === 'failure' ? 'text-red-400' : 'text-yellow-500'
                )}>
                  CI:{pr.ci_status}
                </span>
              </>
            )}
            {(pr.approvals_count ?? 0) > 0 && (
              <>
                <span className="text-muted-foreground/40">·</span>
                <span className="text-[10px] text-emerald-500">
                  {pr.approvals_count} approved
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-shrink-0 flex-col items-end gap-1.5">
          <span className="text-xs text-muted-foreground">
            {timeAgo(pr.last_commit_at)}
          </span>
          <ActivityBar score={pr.activity_score} />
        </div>
      </CardContent>
    </Card>
  );
}

export function PRList({ prs, conflicts }: Props) {
  const conflictingBranches = new Set(
    conflicts.flatMap((c) => [c.branch_a, c.branch_b])
  );

  const sorted = [...prs].sort(
    (a, b) => (b.last_commit_at ?? 0) - (a.last_commit_at ?? 0)
  );
  const active = sorted.filter((p) => !p.is_stale);
  const stale = sorted.filter((p) => p.is_stale);

  if (prs.length === 0) {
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
            d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
          />
        </svg>
        <p className="text-sm">No open pull requests</p>
        <p className="mt-1 text-xs opacity-60">Waiting for daemon sync…</p>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {active.map((pr) => (
        <PRCard
          key={pr.pr_number}
          pr={pr}
          hasConflict={conflictingBranches.has(pr.head_branch)}
        />
      ))}

      {stale.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer select-none px-1 py-1 text-xs text-muted-foreground hover:text-foreground/70 transition-colors">
            {stale.length} stale PR{stale.length !== 1 ? 's' : ''}
          </summary>
          <div className="mt-1.5 space-y-1.5">
            {stale.map((pr) => (
              <PRCard
                key={pr.pr_number}
                pr={pr}
                hasConflict={conflictingBranches.has(pr.head_branch)}
                dim
              />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
