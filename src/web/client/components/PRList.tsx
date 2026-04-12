import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Files,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  MessageSquareWarning,
  Users,
  XCircle,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import type { PullRequest, ConflictAlert, GitActivityData } from '@/lib/types';

interface Props {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  activity: GitActivityData | null;
  onOpenConflicts?: () => void;
}

function timeAgo(ts: number | null): string {
  if (!ts) return '—';
  const secs = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  if (secs < 604800) return `${Math.floor(secs / 86400)}d ago`;
  return `${Math.floor(secs / 604800)}w ago`;
}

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
  for (let i = 0; i < login.length; i++) {
    hash = (hash * 31 + login.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

function Avatar({
  login,
  size = 'md',
}: {
  login: string;
  size?: 'sm' | 'md';
}) {
  const initials = login
    .split(/[\W_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('')
    .slice(0, 2) || login.slice(0, 2).toUpperCase();

  return (
    <div
      className={cn(
        'flex flex-shrink-0 items-center justify-center rounded-full font-semibold text-white',
        size === 'sm' ? 'size-6 text-[10px]' : 'size-9 text-xs',
        avatarColor(login),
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
        : 'bg-red-500';

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex items-center gap-2">
          <div className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
            <div
              className={cn('h-full rounded-full transition-all', barColor)}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="font-mono text-[11px] text-zinc-500">{pct}%</span>
        </div>
      </TooltipTrigger>
      <TooltipContent>Activity score: {pct}%</TooltipContent>
    </Tooltip>
  );
}

function reviewBadge(review: PullRequest['review_decision']) {
  switch (review) {
    case 'APPROVED':
      return {
        label: 'APPROVED',
        className: 'border-emerald-800/60 bg-emerald-950/40 text-emerald-400',
      };
    case 'CHANGES_REQUESTED':
      return {
        label: 'CHANGES REQUESTED',
        className: 'border-orange-800/60 bg-orange-950/40 text-orange-400',
      };
    case 'REVIEW_REQUIRED':
      return {
        label: 'REVIEW REQUIRED',
        className: 'border-yellow-800/60 bg-yellow-950/40 text-yellow-400',
      };
    default:
      return {
        label: 'NO REVIEW',
        className: 'border-zinc-800 bg-zinc-900/70 text-zinc-500',
      };
  }
}

function ciBadge(status: PullRequest['ci_status']) {
  switch (status) {
    case 'success':
      return {
        icon: CheckCircle2,
        label: 'success',
        className: 'border-emerald-800/60 bg-emerald-950/40 text-emerald-400',
      };
    case 'failure':
      return {
        icon: XCircle,
        label: 'failure',
        className: 'border-red-800/60 bg-red-950/40 text-red-400',
      };
    case 'pending':
      return {
        icon: LoaderCircle,
        label: 'pending',
        className: 'border-yellow-800/60 bg-yellow-950/40 text-yellow-400',
      };
    default:
      return null;
  }
}

function SummaryTile({
  icon: Icon,
  label,
  value,
  accent = 'text-cyan-400',
  onClick,
}: {
  icon: React.ElementType;
  label: string;
  value: string;
  accent?: string;
  onClick?: () => void;
}) {
  const content = (
    <div
      className={cn(
        'rounded-xl border border-zinc-800 bg-zinc-900/50 px-3 py-3 text-left transition-colors',
        onClick && 'hover:border-zinc-700 hover:bg-zinc-900/80',
      )}
    >
      <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.18em] text-zinc-500">
        <Icon className="size-3.5" />
        <span>{label}</span>
      </div>
      <p className={cn('mt-2 text-lg font-semibold text-zinc-100', accent)}>{value}</p>
    </div>
  );

  if (!onClick) return content;

  return (
    <button type="button" onClick={onClick} className="w-full">
      {content}
    </button>
  );
}

function CommitTimeline({ activity }: { activity: GitActivityData | null }) {
  const commits = [...(activity?.commits ?? [])]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 8);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.24em] text-zinc-500">Recent Commits</p>
          <p className="mt-1 text-xs text-zinc-600">
            Latest branch activity, even when the PR queue is empty.
          </p>
        </div>
        <Badge variant="outline" className="border-zinc-800 bg-zinc-900/60 text-zinc-500">
          {commits.length} showing
        </Badge>
      </div>

      {commits.length === 0 ? (
        <Card className="gap-0 border-zinc-800 bg-zinc-900/40 py-0">
          <CardContent className="px-4 py-5 text-sm text-zinc-500">
            No recent commits found yet.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-1.5">
          {commits.map((commit) => (
            <div
              key={commit.hash}
              className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/35 px-3 py-3"
            >
              <div className="mt-1 flex flex-col items-center">
                <CircleDot className="size-3.5 text-cyan-400" />
                <div className="mt-1 h-full w-px bg-zinc-800" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-cyan-400">{commit.short_hash}</span>
                  <span className="truncate text-sm font-medium text-zinc-100">{commit.message}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                  <span>@{commit.author_name}</span>
                  <span className="text-zinc-700">·</span>
                  <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-zinc-400">
                    {commit.branch}
                  </span>
                  <span className="text-zinc-700">·</span>
                  <span>{timeAgo(commit.timestamp)}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PRCard({
  pr,
  conflicts,
  dim = false,
}: {
  pr: PullRequest;
  conflicts: ConflictAlert[];
  dim?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const review = reviewBadge(pr.review_decision);
  const ci = ciBadge(pr.ci_status);
  const conflictFiles = new Set(conflicts.flatMap((conflict) => conflict.shared_files));
  const files = [...new Set([...(pr.files_touched ?? []), ...conflictFiles])].sort();
  const fileCount = Math.max(pr.file_count ?? 0, files.length);
  const hasConflict = conflicts.length > 0;

  return (
    <Card
      className={cn(
        'gap-0 overflow-hidden border py-0 transition-colors',
        hasConflict
          ? 'border-orange-800/50 bg-orange-950/10 hover:bg-orange-950/15'
          : 'border-zinc-800 bg-zinc-900/45 hover:border-zinc-700 hover:bg-zinc-900/70',
        dim && 'opacity-55',
      )}
    >
      <div
        className={cn(
          'h-1 w-full',
          pr.activity_score > 0.7
            ? 'bg-emerald-500'
            : pr.activity_score > 0.3
              ? 'bg-yellow-500'
              : 'bg-red-500',
        )}
      />
      <CardContent className="px-4 py-4">
        <div className="flex items-start gap-3">
          <Avatar login={pr.author_login} />

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-start gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <p className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-6 text-zinc-100">
                    {pr.title}
                  </p>
                </TooltipTrigger>
                <TooltipContent>{pr.title}</TooltipContent>
              </Tooltip>

              <Badge variant="outline" className={cn('px-2 py-0.5 text-[10px] font-semibold', review.className)}>
                {review.label}
              </Badge>

              {ci && (
                <Badge variant="outline" className={cn('px-2 py-0.5 text-[10px] font-semibold', ci.className)}>
                  <ci.icon className={cn('size-3', ci.label === 'pending' && 'animate-spin')} />
                  {ci.label}
                </Badge>
              )}

              {pr.is_draft === 1 && (
                <Badge variant="outline" className="border-zinc-800 bg-zinc-900/80 text-zinc-500">
                  DRAFT
                </Badge>
              )}

              {hasConflict && (
                <Badge variant="outline" className="border-orange-800/60 bg-orange-950/40 text-orange-400">
                  CONFLICT
                </Badge>
              )}
            </div>

            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span className="font-medium text-zinc-300">@{pr.author_login}</span>
              <span className="text-zinc-700">·</span>
              <span className="inline-flex items-center gap-1 rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-zinc-400">
                <GitBranch className="size-3" />
                {pr.head_branch}
              </span>
              <span className="text-zinc-700">→</span>
              <span className="font-mono text-[11px] text-zinc-500">{pr.base_branch}</span>
              <span className="text-zinc-700">·</span>
              <span className="font-mono text-[11px] text-cyan-400">#{pr.pr_number}</span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {(pr.approvals_count ?? 0) > 0 && (
                <Badge variant="outline" className="border-emerald-800/60 bg-emerald-950/40 text-emerald-400">
                  {pr.approvals_count} approval{pr.approvals_count === 1 ? '' : 's'}
                </Badge>
              )}

              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                className="inline-flex items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900/70 px-2.5 py-1 text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200"
              >
                {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                +{fileCount} file{fileCount === 1 ? '' : 's'}
              </button>

              <span className="text-[11px] text-zinc-600">{timeAgo(pr.last_commit_at)}</span>
            </div>
          </div>

          <div className="flex flex-col items-end gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-zinc-600">activity</p>
            <ActivityBar score={pr.activity_score} />
          </div>
        </div>

        {expanded && (
          <div className="mt-4 rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                Files Touched
              </p>
              <span className="text-[11px] text-zinc-600">{files.length} paths</span>
            </div>
            <div className="space-y-1">
              {files.length === 0 ? (
                <p className="text-xs text-zinc-600">File detail not synced yet.</p>
              ) : (
                files.map((file) => (
                  <div
                    key={file}
                    className="flex items-center gap-2 rounded-md px-2 py-1 text-xs text-zinc-400"
                  >
                    <span
                      className={cn(
                        'size-1.5 rounded-full',
                        conflictFiles.has(file) ? 'bg-orange-500' : 'bg-cyan-500',
                      )}
                    />
                    <span
                      className={cn(
                        'truncate font-mono',
                        conflictFiles.has(file) ? 'text-orange-300' : 'text-zinc-300',
                      )}
                    >
                      {file}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function PRList({ prs, conflicts, activity, onOpenConflicts }: Props) {
  const conflictByBranch = new Map<string, ConflictAlert[]>();
  for (const conflict of conflicts) {
    conflictByBranch.set(conflict.branch_a, [...(conflictByBranch.get(conflict.branch_a) ?? []), conflict]);
    conflictByBranch.set(conflict.branch_b, [...(conflictByBranch.get(conflict.branch_b) ?? []), conflict]);
  }

  const sorted = [...prs].sort((a, b) => (b.last_commit_at ?? 0) - (a.last_commit_at ?? 0));
  const active = sorted.filter((pr) => pr.is_stale !== 1);
  const stale = sorted.filter((pr) => pr.is_stale === 1);

  const filesInReview = active.reduce((sum, pr) => sum + (pr.file_count ?? pr.files_touched?.length ?? 0), 0);
  const activeAuthors = new Set<string>([
    ...active.map((pr) => pr.author_login),
    ...(activity?.commits ?? []).slice(0, 10).map((commit) => commit.author_name),
  ]);

  return (
    <div className="space-y-5">
      <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
        <SummaryTile icon={GitPullRequest} label="Active PRs" value={`${active.length}`} />
        <SummaryTile
          icon={MessageSquareWarning}
          label="Conflicts"
          value={`${conflicts.length}`}
          accent={conflicts.length > 0 ? 'text-orange-400' : 'text-zinc-100'}
          onClick={conflicts.length > 0 ? onOpenConflicts : undefined}
        />
        <SummaryTile icon={Files} label="Files In Review" value={`${filesInReview}`} accent="text-cyan-400" />
        <SummaryTile
          icon={Users}
          label="Active Members"
          value={`${activeAuthors.size}`}
          accent="text-emerald-400"
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-zinc-500">Open Pull Requests</p>
            <p className="mt-1 text-xs text-zinc-600">
              Review state, CI, touched files, and conflict risk in one place.
            </p>
          </div>
          {stale.length > 0 && (
            <Badge variant="outline" className="border-zinc-800 bg-zinc-900/70 text-zinc-500">
              {stale.length} stale
            </Badge>
          )}
        </div>

        {active.length === 0 ? (
          <Card className="gap-0 border-zinc-800 bg-zinc-900/40 py-0">
            <CardContent className="px-4 py-8">
              <div className="flex items-center gap-3 text-zinc-500">
                <div className="flex size-10 items-center justify-center rounded-full bg-zinc-900">
                  <GitPullRequest className="size-4 text-zinc-600" />
                </div>
                <div>
                  <p className="text-sm font-medium text-zinc-300">No active PRs right now</p>
                  <p className="mt-1 text-xs text-zinc-600">
                    Recent commit activity stays visible below so the page still has signal.
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>
        ) : (
          active.map((pr) => (
            <PRCard
              key={pr.pr_number}
              pr={pr}
              conflicts={conflictByBranch.get(pr.head_branch) ?? []}
            />
          ))
        )}

        {stale.length > 0 && (
          <details className="rounded-xl border border-zinc-800 bg-zinc-900/30 px-4 py-3">
            <summary className="cursor-pointer list-none text-sm font-medium text-zinc-400">
              <span className="inline-flex items-center gap-2">
                <AlertTriangle className="size-4 text-zinc-600" />
                Stale PRs ({stale.length})
              </span>
            </summary>
            <div className="mt-3 space-y-2">
              {stale.map((pr) => (
                <PRCard
                  key={pr.pr_number}
                  pr={pr}
                  conflicts={conflictByBranch.get(pr.head_branch) ?? []}
                  dim
                />
              ))}
            </div>
          </details>
        )}
      </div>

      <Separator className="bg-zinc-800" />

      <CommitTimeline activity={activity} />
    </div>
  );
}
