import React from 'react';
import { Card, CardContent } from '@/components/ui/card';
import type { HarvestedDecision } from '@/lib/types';

interface Props {
  decisions: HarvestedDecision[];
}

function timeAgo(ts: number): string {
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

export function DecisionsPanel({ decisions }: Props) {
  if (decisions.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <p className="text-sm">No decisions harvested yet</p>
        <p className="mt-1 text-xs opacity-60">
          Decisions are auto-extracted from PR descriptions
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {decisions.map((d) => (
        <Card key={d.id} className="gap-0 rounded-lg py-0">
          <CardContent className="px-3 py-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{d.title}</p>
                <p className="mt-1 text-xs text-muted-foreground line-clamp-2">
                  {d.body}
                </p>
              </div>
              <div className="flex flex-shrink-0 flex-col items-end gap-0.5">
                <span className="font-mono text-xs text-muted-foreground">
                  PR #{d.pr_number}
                </span>
                <span className="text-[10px] text-muted-foreground/60">
                  {timeAgo(d.detected_at)}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
