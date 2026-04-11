import React from 'react';
import { cn } from '@/lib/utils';

interface Authority {
  author: string;
  prCount: number;
  linesChanged: number;
}

interface Decision {
  title: string;
  sourcePR: number;
  sourceAuthor: string | null;
  detectedAt: number;
}

interface Props {
  changesWith: string[];
  authority: Authority[];
  decision: Decision | null;
  onNavigate: (fileId: string) => void;
}

function shortName(p: string) { return p.split('/').pop() ?? p; }

function timeAgo(ts: number): string {
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  const days = Math.floor(secs / 86400);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

export function ImpactPanel({ changesWith, authority, decision, onNavigate }: Props) {
  return (
    <div className="p-4 space-y-4">
      {/* Authority */}
      {authority.length > 0 && (
        <div>
          <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-widest text-zinc-500">Authority</p>
          <div className="space-y-2">
            {authority.map((a, i) => (
              <div key={a.author} className="flex items-center justify-between rounded-lg bg-zinc-800/30 px-3 py-2">
                <div className="flex items-center gap-2">
                  {i === 0 && <span className="text-sm text-amber-500">{'\u2605'}</span>}
                  <span className={cn('font-mono text-[13px]', i === 0 ? 'font-medium text-zinc-100' : 'text-zinc-400')}>
                    @{a.author}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <div className="h-1.5 w-16 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className={cn('h-full rounded-full', i === 0 ? 'bg-amber-500/60' : 'bg-zinc-600')}
                        style={{ width: `${Math.min(100, (a.linesChanged / Math.max(authority[0]!.linesChanged, 1)) * 100)}%` }}
                      />
                    </div>
                  </div>
                  <span className="font-mono text-xs text-zinc-400 w-20 text-right">
                    {a.prCount} PR{a.prCount !== 1 ? 's' : ''} · {a.linesChanged}L
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Changes With */}
      {changesWith.length > 0 && (
        <div>
          <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
            Changes With
            <span className="ml-2 text-zinc-600">{changesWith.length} files</span>
          </p>
          <div className="flex flex-wrap gap-1.5">
            {changesWith.slice(0, 10).map(f => (
              <button
                key={f}
                onClick={() => onNavigate(f)}
                className="group rounded-lg border border-zinc-700/30 bg-zinc-800/40 px-2.5 py-1.5 transition-all hover:border-cyan-700/40 hover:bg-cyan-950/20"
              >
                <span className="font-mono text-xs text-zinc-300 transition-colors group-hover:text-cyan-400">
                  {shortName(f)}
                </span>
              </button>
            ))}
            {changesWith.length > 10 && (
              <span className="px-2.5 py-1.5 font-mono text-xs text-zinc-600">
                +{changesWith.length - 10} more
              </span>
            )}
          </div>
        </div>
      )}

      {/* Decision */}
      {decision && (
        <div>
          <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-widest text-zinc-500">Team Decision</p>
          <div className="rounded-lg border border-zinc-700/25 bg-zinc-800/30 px-4 py-3">
            <p className="font-mono text-[13px] leading-relaxed text-zinc-200">
              &ldquo;{decision.title}&rdquo;
            </p>
            <div className="mt-2 flex items-center gap-2">
              <span className="font-mono text-xs text-cyan-500">PR #{decision.sourcePR}</span>
              {decision.sourceAuthor && (
                <span className="font-mono text-xs text-zinc-400">@{decision.sourceAuthor}</span>
              )}
              <span className="font-mono text-xs text-zinc-600">{timeAgo(decision.detectedAt)}</span>
            </div>
          </div>
        </div>
      )}

      {changesWith.length === 0 && authority.length === 0 && !decision && (
        <div className="flex items-center justify-center py-8">
          <p className="font-mono text-sm text-zinc-600">No impact data</p>
        </div>
      )}
    </div>
  );
}
