import React, { useState } from 'react';
import { LoaderCircle, ScrollText } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import type { DecisionAction, HarvestedDecision } from '@/lib/types';

interface Props {
  decisions: HarvestedDecision[];
  onDecisionAction: (id: string, action: DecisionAction) => Promise<void>;
}

function timeAgo(ts: number): string {
  const secs = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function decisionType(title: string, body: string): {
  label: string;
  className: string;
} {
  const text = `${title} ${body}`.toLowerCase();

  if (
    text.includes('do not') ||
    text.includes('don’t') ||
    text.includes("don't") ||
    text.includes('avoid') ||
    text.includes('rejected')
  ) {
    return {
      label: 'Rejected Approach',
      className: 'border-orange-800/60 bg-orange-950/40 text-orange-300',
    };
  }

  if (
    text.includes('architecture') ||
    text.includes('design') ||
    text.includes('schema') ||
    text.includes('refactor') ||
    text.includes('service boundary')
  ) {
    return {
      label: 'Architecture',
      className: 'border-cyan-800/60 bg-cyan-950/30 text-cyan-300',
    };
  }

  if (
    text.includes('must') ||
    text.includes('required') ||
    text.includes('constraint') ||
    text.includes('cannot') ||
    text.includes('blocked')
  ) {
    return {
      label: 'Constraint',
      className: 'border-red-800/60 bg-red-950/30 text-red-300',
    };
  }

  if (
    text.includes('process') ||
    text.includes('review') ||
    text.includes('workflow') ||
    text.includes('rollout') ||
    text.includes('release')
  ) {
    return {
      label: 'Process',
      className: 'border-yellow-800/60 bg-yellow-950/30 text-yellow-300',
    };
  }

  return {
    label: 'Decision',
    className: 'border-zinc-800 bg-zinc-900/70 text-zinc-400',
  };
}

function statusBadge(accepted: HarvestedDecision['accepted']) {
  if (accepted === 1) {
    return {
      label: 'Accepted',
      dot: 'bg-emerald-500',
      className: 'border-emerald-800/60 bg-emerald-950/30 text-emerald-300',
    };
  }

  return {
    label: 'Pending',
    dot: 'bg-yellow-500',
    className: 'border-yellow-800/60 bg-yellow-950/30 text-yellow-300',
  };
}

function EmptyState() {
  return (
    <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 px-6 py-12 text-center">
      <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-zinc-900">
        <ScrollText className="size-5 text-zinc-500" />
      </div>
      <p className="mt-4 text-sm font-medium text-zinc-300">No decisions found</p>
      <p className="mt-1 text-xs text-zinc-600">
        Decisions are auto-extracted from PR descriptions when you include
        {' '}
        <span className="font-mono text-zinc-500">## Decision</span>
        ,
        {' '}
        <span className="font-mono text-zinc-500">Decision:</span>
        , or
        {' '}
        <span className="font-mono text-zinc-500">&gt; [!IMPORTANT]</span>
        {' '}
        blocks.
      </p>
    </div>
  );
}

function DecisionCard({
  decision,
  pendingAction,
  onAction,
}: {
  decision: HarvestedDecision;
  pendingAction: DecisionAction | null;
  onAction: (action: DecisionAction) => Promise<void>;
}) {
  const type = decisionType(decision.title, decision.body);
  const status = statusBadge(decision.accepted);

  return (
    <Card className="gap-0 overflow-hidden border border-zinc-800 bg-zinc-900/45 py-0">
      <CardContent className="px-4 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-zinc-100">{decision.title}</h3>
              <Badge variant="outline" className={cn('px-2 py-0.5 text-[10px] font-semibold', type.className)}>
                {type.label}
              </Badge>
              <Badge variant="outline" className={cn('px-2 py-0.5 text-[10px] font-semibold', status.className)}>
                <span className={cn('size-1.5 rounded-full', status.dot)} />
                {status.label}
              </Badge>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span className="rounded bg-zinc-950/80 px-2 py-1 font-mono text-cyan-400">
                From PR #{decision.pr_number}
              </span>
              <span>Harvested {timeAgo(decision.detected_at)}</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={decision.accepted === 1 || pendingAction !== null}
              className="border-emerald-800/60 bg-emerald-950/20 text-emerald-300 hover:bg-emerald-950/40"
              onClick={() => void onAction('accept')}
            >
              {pendingAction === 'accept' ? <LoaderCircle className="size-3 animate-spin" /> : null}
              Accept
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={pendingAction !== null}
              className="border-zinc-800 bg-zinc-950/80 text-zinc-300 hover:bg-zinc-900"
              onClick={() => void onAction('dismiss')}
            >
              {pendingAction === 'dismiss' ? <LoaderCircle className="size-3 animate-spin" /> : null}
              Dismiss
            </Button>
          </div>
        </div>

        <p className="mt-4 whitespace-pre-wrap text-sm leading-6 text-zinc-300">{decision.body}</p>

        <Separator className="my-4 bg-zinc-800" />

        <div>
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
            Related Files
          </p>
          {decision.related_files && decision.related_files.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {decision.related_files.slice(0, 8).map((file) => (
                <Badge
                  key={`${decision.id}-${file}`}
                  variant="outline"
                  className="border-zinc-800 bg-zinc-950/80 font-mono text-[11px] text-zinc-400"
                >
                  {file}
                </Badge>
              ))}
              {decision.related_files.length > 8 && (
                <Badge variant="outline" className="border-zinc-800 bg-zinc-950/80 text-zinc-500">
                  +{decision.related_files.length - 8} more
                </Badge>
              )}
            </div>
          ) : (
            <p className="text-xs text-zinc-600">No related file list available for this PR yet.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function DecisionsPanel({ decisions, onDecisionAction }: Props) {
  const [pendingById, setPendingById] = useState<Record<string, DecisionAction | null>>({});
  const pending = decisions.filter((decision) => decision.accepted === 0);
  const accepted = decisions.filter((decision) => decision.accepted === 1);

  if (decisions.length === 0) {
    return <EmptyState />;
  }

  const runAction = async (decisionId: string, action: DecisionAction) => {
    setPendingById((current) => ({ ...current, [decisionId]: action }));
    try {
      await onDecisionAction(decisionId, action);
    } finally {
      setPendingById((current) => ({ ...current, [decisionId]: null }));
    }
  };

  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-zinc-500">Pending Decisions</p>
            <p className="mt-1 text-xs text-zinc-600">These need a quick accept or dismiss pass.</p>
          </div>
          <Badge variant="outline" className="border-yellow-800/60 bg-yellow-950/30 text-yellow-300">
            {pending.length}
          </Badge>
        </div>

        {pending.length === 0 ? (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-4 text-sm text-zinc-500">
            No pending harvested decisions.
          </div>
        ) : (
          pending.map((decision) => (
            <DecisionCard
              key={decision.id}
              decision={decision}
              pendingAction={pendingById[decision.id] ?? null}
              onAction={(action) => runAction(decision.id, action)}
            />
          ))
        )}
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-zinc-500">Accepted Reference</p>
            <p className="mt-1 text-xs text-zinc-600">Accepted decisions stay here as working constraints.</p>
          </div>
          <Badge variant="outline" className="border-emerald-800/60 bg-emerald-950/30 text-emerald-300">
            {accepted.length}
          </Badge>
        </div>

        {accepted.length === 0 ? (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-4 text-sm text-zinc-500">
            No accepted decisions yet.
          </div>
        ) : (
          accepted.map((decision) => (
            <DecisionCard
              key={decision.id}
              decision={decision}
              pendingAction={pendingById[decision.id] ?? null}
              onAction={(action) => runAction(decision.id, action)}
            />
          ))
        )}
      </section>
    </div>
  );
}
