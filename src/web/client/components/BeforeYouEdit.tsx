import React from 'react';
import { cn } from '@/lib/utils';

interface PRInfo {
  prNumber: number;
  author: string;
  title: string;
  lineRange: string | null;
  isDraft: boolean;
  reviewStatus: string | null;
  ciStatus: string | null;
}

interface Props {
  whosHere: PRInfo[];
  hasConflict: boolean;
}

function parseRange(lr: string | null): [number, number] | null {
  if (!lr) return null;
  const m = lr.match(/L(\d+)-L(\d+)/);
  if (!m) return null;
  return [parseInt(m[1]!), parseInt(m[2]!)];
}

function mergeScore(pr: PRInfo): number {
  let s = 0;
  if (pr.reviewStatus === 'APPROVED') s += 100;
  if (pr.ciStatus === 'success') s += 50;
  if (pr.isDraft) s -= 80;
  if (pr.reviewStatus === 'CHANGES_REQUESTED') s -= 40;
  if (pr.ciStatus === 'failure') s -= 30;
  return s;
}

function mergeLabel(pr: PRInfo, idx: number): { text: string; color: string } {
  if (idx === 0 && pr.reviewStatus === 'APPROVED' && pr.ciStatus === 'success')
    return { text: 'merge FIRST', color: 'text-emerald-400' };
  if (pr.isDraft) return { text: 'draft \u2014 wait', color: 'text-zinc-500' };
  if (pr.reviewStatus === 'CHANGES_REQUESTED') return { text: 'needs fixes', color: 'text-red-400' };
  if (pr.ciStatus === 'failure') return { text: 'CI failing', color: 'text-red-400' };
  if (pr.ciStatus === 'pending') return { text: 'CI pending', color: 'text-yellow-400' };
  return { text: 'rebase after above', color: 'text-yellow-400' };
}

export function BeforeYouEdit({ whosHere, hasConflict }: Props) {
  if (whosHere.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6">
        <div className="flex size-10 items-center justify-center rounded-full bg-emerald-900/30">
          <span className="text-lg text-emerald-400">{'\u2713'}</span>
        </div>
        <p className="font-mono text-sm font-semibold text-emerald-400">ALL CLEAR</p>
        <p className="text-center font-mono text-xs text-zinc-400">
          No active PRs editing this file.<br />Safe to edit anywhere.
        </p>
      </div>
    );
  }

  const sorted = [...whosHere].sort((a, b) => mergeScore(b) - mergeScore(a));

  const allRanges: Array<[number, number]> = [];
  for (const pr of whosHere) {
    const r = parseRange(pr.lineRange);
    if (r) allRanges.push(r);
  }

  const fileMax = allRanges.length > 0 ? Math.max(...allRanges.map(r => r[1])) : 0;

  // Merge overlapping ranges into danger zones
  const dangerZones: Array<[number, number]> = [];
  if (allRanges.length > 0) {
    const sr = [...allRanges].sort((a, b) => a[0] - b[0]);
    let [cs, ce] = sr[0]!;
    for (let i = 1; i < sr.length; i++) {
      const [ns, ne] = sr[i]!;
      if (ns <= ce + 1) { ce = Math.max(ce, ne); }
      else { dangerZones.push([cs, ce]); cs = ns; ce = ne; }
    }
    dangerZones.push([cs, ce]);
  }

  // Safe zones = gaps
  const safeZones: Array<[number, number]> = [];
  if (dangerZones.length > 0) {
    if (dangerZones[0]![0] > 1) safeZones.push([1, dangerZones[0]![0] - 1]);
    for (let i = 0; i < dangerZones.length - 1; i++) {
      const gs = dangerZones[i]![1] + 1;
      const ge = dangerZones[i + 1]![0] - 1;
      if (ge >= gs) safeZones.push([gs, ge]);
    }
    if (dangerZones[dangerZones.length - 1]![1] < fileMax + 50) {
      safeZones.push([dangerZones[dangerZones.length - 1]![1] + 1, -1]);
    }
  }

  const topPR = sorted[0];
  let waitEstimate: string | null = null;
  if (topPR && topPR.reviewStatus === 'APPROVED' && topPR.ciStatus === 'success') {
    waitEstimate = 'Likely merges within hours';
  } else if (topPR && topPR.ciStatus === 'pending') {
    waitEstimate = 'Waiting on CI \u2014 check back soon';
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto p-4 space-y-4">
      {/* Header signal */}
      <div className={cn(
        'rounded-lg px-4 py-3',
        hasConflict ? 'bg-red-950/40 border border-red-800/30' :
        whosHere.length >= 2 ? 'bg-yellow-950/30 border border-yellow-800/20' :
        'bg-zinc-800/40 border border-zinc-700/30'
      )}>
        <p className={cn(
          'font-mono text-[13px] font-bold',
          hasConflict ? 'text-red-400' : whosHere.length >= 2 ? 'text-yellow-400' : 'text-zinc-300'
        )}>
          {hasConflict ? '\u26A0 WAIT \u2014 active collision' :
           whosHere.length >= 2 ? `\u26A0 CAUTION \u2014 ${whosHere.length} devs editing` :
           '\u2713 LOW RISK \u2014 1 dev editing'}
        </p>
      </div>

      {/* Merge Queue */}
      <div>
        <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
          Merge Queue
        </p>
        <div className="space-y-1.5">
          {sorted.map((pr, i) => {
            const ml = mergeLabel(pr, i);
            return (
              <div key={pr.prNumber} className="flex items-center gap-3 rounded-lg bg-zinc-800/30 px-3 py-2">
                <div className={cn(
                  'flex size-6 flex-shrink-0 items-center justify-center rounded-full font-mono text-xs font-bold',
                  i === 0 && pr.reviewStatus === 'APPROVED' ? 'bg-emerald-900/50 text-emerald-400' :
                  pr.isDraft ? 'bg-zinc-800 text-zinc-600' :
                  pr.ciStatus === 'failure' ? 'bg-red-900/40 text-red-400' :
                  'bg-zinc-800 text-zinc-400'
                )}>
                  {i + 1}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[13px] text-cyan-400">#{pr.prNumber}</span>
                    <span className="font-mono text-[13px] text-zinc-300">@{pr.author}</span>
                  </div>
                </div>
                <span className={cn('font-mono text-[11px] font-medium', ml.color)}>{ml.text}</span>
              </div>
            );
          })}
          {/* YOU row */}
          <div className="flex items-center gap-3 rounded-lg border border-dashed border-cyan-800/30 bg-cyan-950/10 px-3 py-2">
            <div className="flex size-6 flex-shrink-0 items-center justify-center rounded-full bg-cyan-900/30 font-mono text-xs font-bold text-cyan-400">
              {sorted.length + 1}
            </div>
            <span className="font-mono text-[13px] font-medium text-cyan-400">{'\u2192'} YOU</span>
            <span className="ml-auto font-mono text-[11px] text-zinc-500">
              {hasConflict ? 'safe after top merges' : 'safe to start'}
            </span>
          </div>
        </div>
      </div>

      {/* Danger Zones */}
      {dangerZones.length > 0 && (
        <div>
          <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-widest text-red-500/80">
            Danger Zones
          </p>
          <div className="space-y-1.5">
            {dangerZones.map(([s, e], i) => {
              const inZone = whosHere.filter(pr => {
                const r = parseRange(pr.lineRange);
                return r ? r[0] <= e && r[1] >= s : false;
              });
              return (
                <div key={i} className="flex items-center gap-3 rounded-lg bg-red-950/20 border border-red-800/15 px-3 py-2">
                  <span className="font-mono text-[13px] font-semibold text-red-400">L{s}\u2013L{e}</span>
                  <span className="font-mono text-xs text-zinc-400">
                    {inZone.map(p => `@${p.author}`).join(' + ')}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Safe Zones */}
      {safeZones.length > 0 && (
        <div>
          <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-widest text-emerald-500/80">
            Safe Zones
          </p>
          <div className="flex flex-wrap gap-2">
            {safeZones.map(([s, e], i) => (
              <span key={i} className="rounded-lg bg-emerald-950/20 border border-emerald-800/20 px-3 py-1.5 font-mono text-[13px] font-medium text-emerald-400">
                {e === -1 ? `L${s}+` : `L${s}\u2013L${e}`}
              </span>
            ))}
          </div>
          <p className="mt-1.5 font-mono text-[11px] text-zinc-500">
            Edit here \u2014 zero conflict risk
          </p>
        </div>
      )}

      {/* Wait estimate */}
      {hasConflict && whosHere.length > 1 && waitEstimate && (
        <div className="rounded-lg bg-zinc-800/40 border border-zinc-700/20 px-4 py-3">
          <p className="font-mono text-[11px] font-semibold uppercase tracking-widest text-zinc-500">Estimated Wait</p>
          <p className="mt-1 font-mono text-[13px] text-zinc-300">{waitEstimate}</p>
          {topPR && (
            <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
              After #{topPR.prNumber} merges, lines open up
            </p>
          )}
        </div>
      )}
    </div>
  );
}
