import React from 'react';
import { cn } from '@/lib/utils';
import type { HotmapEntry } from '@/lib/types';

interface Props {
  hotmap: HotmapEntry[];
}

const SEV_COLORS: Record<string, string> = {
  critical: 'bg-red-500',
  high: 'bg-orange-500',
  medium: 'bg-yellow-500',
  low: 'bg-zinc-500',
};

export function HotmapPanel({ hotmap }: Props) {
  if (hotmap.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <p className="text-sm">No file activity yet</p>
        <p className="mt-1 text-xs opacity-60">Waiting for daemon sync</p>
      </div>
    );
  }

  const maxPrs = Math.max(...hotmap.map((h) => h.pr_count), 1);

  return (
    <div className="space-y-1.5">
      {hotmap.map((entry) => {
        const pct = Math.round((entry.pr_count / maxPrs) * 100);
        const sevColor = entry.conflict_severity
          ? SEV_COLORS[entry.conflict_severity] ?? 'bg-zinc-600'
          : 'bg-cyan-700/60';

        return (
          <div
            key={entry.dir}
            className="group flex items-center gap-3 rounded-md px-2 py-1.5 transition-colors hover:bg-accent/20"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate font-mono text-sm text-foreground/90">
                  {entry.dir}
                </span>
                {entry.conflict_severity && (
                  <div className="flex items-center gap-1">
                    <div
                      className={cn(
                        'size-1.5 rounded-full',
                        SEV_COLORS[entry.conflict_severity] ?? 'bg-zinc-500',
                      )}
                    />
                    <span
                      className={cn(
                        'text-[10px] font-medium',
                        entry.conflict_severity === 'critical'
                          ? 'text-red-400'
                          : entry.conflict_severity === 'high'
                            ? 'text-orange-400'
                            : entry.conflict_severity === 'medium'
                              ? 'text-yellow-400'
                              : 'text-muted-foreground',
                      )}
                    >
                      {entry.conflict_severity}
                    </span>
                  </div>
                )}
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn('h-full rounded-full transition-all', sevColor)}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
            <span className="flex-shrink-0 font-mono text-xs text-muted-foreground">
              {entry.pr_count} PR{entry.pr_count !== 1 ? 's' : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}
