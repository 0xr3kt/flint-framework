import React, { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';

// ── Types (mirrors backend) ────────────────────────────────────────────────

interface PR { prNumber: number; author: string; title: string; branch: string; lineRange: string | null; lineStart: number | null; lineEnd: number | null; isDraft: boolean; reviewStatus: string | null; ciStatus: string | null; lastPushedAt: number | null; }
interface Conflict { severity: string; authorA: string; authorB: string; prA: number; prB: number; reasons: string[]; }
interface Authority { author: string; prCount: number; linesChanged: number; }
interface Decision { title: string; sourcePR: number; sourceAuthor: string | null; detectedAt: number; }
interface Overlap { start: number; end: number; authors: string[]; prs: number[]; }
interface WhatIf { prNumber: number; author: string; consequences: string[]; }
interface CoChange { filePath: string; hasConflict: boolean; prCount: number; }
interface Patch { prNumber: number; patch: string | null; additions: number; deletions: number; }
interface Comment { prNumber: number; author: string; body: string; lineNumber: number | null; createdAt: number; }
interface FileDetail {
  filePath: string;
  status: { level: 'collision' | 'overlap' | 'shared' | 'clear'; label: string };
  whosHere: PR[]; conflicts: Conflict[]; overlaps: Overlap[]; whatIf: WhatIf[];
  authority: Authority[]; changesWith: CoChange[]; decisions: Decision[];
  churn: { count90d: number; lastMergedAt: number | null; lastMergedBy: string | null };
  conflictHistory: number;
  patches: Patch[]; comments: Comment[];
  recentActivity: Array<{ author: string; prNumber: number; mergedAt: number; additions: number; deletions: number }>;
}

// ── Helpers ────────────────────────────────────────────────────────────────

const STATUS_CFG: Record<string, { bg: string; text: string; border: string; icon: string }> = {
  collision: { bg: 'bg-red-500/10', text: 'text-red-400', border: 'border-red-500/20', icon: '\u26A1' },
  overlap:   { bg: 'bg-orange-500/10', text: 'text-orange-400', border: 'border-orange-500/20', icon: '\u26A0' },
  shared:    { bg: 'bg-yellow-500/8', text: 'text-yellow-400', border: 'border-yellow-500/15', icon: '\uD83D\uDC65' },
  clear:     { bg: 'bg-emerald-500/8', text: 'text-emerald-400', border: 'border-emerald-500/15', icon: '\u2713' },
};
const SEV_CLR: Record<string, string> = { critical: 'text-red-400', high: 'text-orange-400', medium: 'text-yellow-400', low: 'text-zinc-400' };
const AUTHOR_CLR = ['text-cyan-400', 'text-violet-400', 'text-teal-400', 'text-amber-400', 'text-pink-400'];
const AUTHOR_BAR = ['bg-cyan-500', 'bg-violet-500', 'bg-teal-500', 'bg-amber-500', 'bg-pink-500'];
const OVERLAP_BAR = 'bg-red-500';

function shortName(p: string) { return p.split('/').pop() ?? p; }
function timeAgo(ts: number): string {
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  const d = Math.floor(s / 86400);
  return d < 7 ? `${d}d ago` : `${Math.floor(d / 7)}w ago`;
}

// ── Main Component ─────────────────────────────────────────────────────────

interface Props { fileId: string; repo: string; onClose: () => void; onNavigate: (fileId: string) => void; }

export function FileInspectorLayout({ fileId, repo, onClose, onNavigate }: Props) {
  const [data, setData] = useState<FileDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setLoading(true); setData(null); setOpen(false);
    fetch(`/api/atlas/node-detail?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(fileId)}`)
      .then(r => r.json())
      .then((d: FileDetail) => { setData(d); setLoading(false); requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true))); })
      .catch(() => setLoading(false));
  }, [fileId, repo]);

  const handleClose = () => { setOpen(false); setTimeout(onClose, 350); };
  const st = data ? STATUS_CFG[data.status.level] ?? STATUS_CFG.clear! : STATUS_CFG.clear!;

  return (
    <>
      {/* Click-away */}
      <div className={cn('absolute inset-0 z-20', open ? '' : 'pointer-events-none')} onClick={handleClose} />

      {loading && (
        <div className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none">
          <div className="size-6 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
        </div>
      )}

      {data && (
        <>
          {/* ── Bottom bar ── */}
          <div className={cn('absolute bottom-5 left-1/2 z-40 -translate-x-1/2 transition-all duration-300', open ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0')}>
            <div className="flex items-center gap-4 rounded-2xl border border-zinc-700/50 bg-zinc-900/95 px-5 py-3 backdrop-blur-lg shadow-2xl">
              <div className={cn('flex items-center gap-2 rounded-lg border px-3 py-1.5', st.bg, st.border)}>
                <span className="text-base">{st.icon}</span>
                <span className={cn('font-mono text-sm font-bold', st.text)}>{data.status.label}</span>
              </div>
              <div>
                <p className="font-mono text-base font-semibold text-zinc-100">{shortName(fileId)}</p>
                <p className="font-mono text-xs text-zinc-500">{fileId}</p>
              </div>
              <button onClick={handleClose} className="ml-4 rounded-lg p-2 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 transition-colors">
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2 2l10 10M12 2l-10 10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
              </button>
            </div>
          </div>

          {/* ── LEFT: Risk & Scenarios ── */}
          <div
            className={cn('pointer-events-auto absolute left-4 top-4 bottom-20 z-30 w-[420px] overflow-hidden rounded-2xl border border-zinc-700/40 bg-zinc-900/95 backdrop-blur-lg transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]')}
            style={{ transform: open ? 'translateX(0)' : 'translateX(-110%)', opacity: open ? 1 : 0 }}
          >
            <div className="border-b border-zinc-700/30 px-5 py-3">
              <p className="font-mono text-xs font-bold uppercase tracking-[0.2em] text-zinc-400">Risk & Scenarios</p>
            </div>
            <div className="h-[calc(100%-44px)] overflow-y-auto">
              <LeftCard data={data} />
            </div>
          </div>

          {/* ── RIGHT: File Intelligence ── */}
          <div
            className={cn('pointer-events-auto absolute right-4 top-4 bottom-20 z-30 w-[400px] overflow-hidden rounded-2xl border border-zinc-700/40 bg-zinc-900/95 backdrop-blur-lg transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]')}
            style={{ transform: open ? 'translateX(0)' : 'translateX(110%)', opacity: open ? 1 : 0, transitionDelay: open ? '60ms' : '0ms' }}
          >
            <div className="border-b border-zinc-700/30 px-5 py-3">
              <p className="font-mono text-xs font-bold uppercase tracking-[0.2em] text-zinc-400">File Intelligence</p>
            </div>
            <div className="h-[calc(100%-44px)] overflow-y-auto">
              <RightCard data={data} onNavigate={onNavigate} />
            </div>
          </div>
        </>
      )}
    </>
  );
}

// ── Section header ─────────────────────────────────────────────────────────

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <p className="mb-3 font-mono text-[11px] font-bold uppercase tracking-[0.2em] text-zinc-500">{children}</p>;
}

// ════════════════════════════════════════════════════════════════════════════
// LEFT CARD: Merge Strategy + Conflict Resolution
// ════════════════════════════════════════════════════════════════════════════

// Score PRs for merge order: higher = should merge first
function mergeReadiness(pr: PR): { score: number; label: string; color: string; icon: string } {
  let s = 0;
  if (pr.reviewStatus === 'APPROVED') s += 100;
  if (pr.ciStatus === 'success') s += 50;
  if (!pr.isDraft) s += 20;
  if (pr.ciStatus === 'failure') s -= 60;
  if (pr.reviewStatus === 'CHANGES_REQUESTED') s -= 40;
  if (pr.isDraft) s -= 80;

  if (s >= 150) return { score: s, label: 'Ready to merge', color: 'text-emerald-400', icon: '\u2713' };
  if (s >= 50)  return { score: s, label: 'In review', color: 'text-cyan-400', icon: '\u25CB' };
  if (pr.isDraft) return { score: s, label: 'Draft', color: 'text-zinc-500', icon: '\u25CB' };
  if (pr.ciStatus === 'failure') return { score: s, label: 'CI failing', color: 'text-red-400', icon: '\u2717' };
  if (pr.reviewStatus === 'CHANGES_REQUESTED') return { score: s, label: 'Changes requested', color: 'text-orange-400', icon: '!' };
  return { score: s, label: 'Pending', color: 'text-zinc-400', icon: '\u2026' };
}

function resolutionStrategy(overlap: Overlap, prs: PR[]): string {
  const prA = prs.find(p => p.prNumber === overlap.prs[0]);
  const prB = prs.find(p => p.prNumber === overlap.prs[1]);
  if (!prA || !prB) return 'Manual review needed';

  const readyA = mergeReadiness(prA);
  const readyB = mergeReadiness(prB);

  if (readyA.score >= 150 && readyB.score < 50)
    return `Merge #${prA.prNumber} first \u2192 @${prB.author} rebases after`;
  if (readyB.score >= 150 && readyA.score < 50)
    return `Merge #${prB.prNumber} first \u2192 @${prA.author} rebases after`;
  if (readyA.score >= 150 && readyB.score >= 150)
    return `Both ready \u2014 coordinate merge order to avoid rebase churn`;
  if (prA.isDraft && prB.isDraft)
    return `Both drafts \u2014 resolve overlap before either is ready`;
  return `Wait for review completion, then merge higher-priority PR first`;
}

function LeftCard({ data }: { data: FileDetail }) {
  // Sort PRs by merge readiness (highest first = merge first)
  const sorted = [...data.whosHere].sort((a, b) => mergeReadiness(b).score - mergeReadiness(a).score);
  const hasConflicts = data.conflicts.length > 0;
  const hasOverlaps = data.overlaps.length > 0;

  return (
    <div className="p-5 space-y-6">
      {/* ── Merge Strategy ── */}
      {sorted.length >= 2 && (
        <div>
          <SectionTitle>Merge Order</SectionTitle>
          <p className="mb-3 font-mono text-xs text-zinc-500">Ranked by GitHub readiness signals</p>
          <div className="space-y-2">
            {sorted.map((pr, i) => {
              const r = mergeReadiness(pr);
              const patch = data.patches.find(p => p.prNumber === pr.prNumber);
              return (
                <div key={pr.prNumber} className={cn(
                  'rounded-xl px-4 py-3',
                  i === 0 ? 'bg-emerald-500/5 border border-emerald-500/15' : 'bg-zinc-800/30'
                )}>
                  <div className="flex items-center gap-3">
                    <span className={cn('flex size-7 flex-shrink-0 items-center justify-center rounded-full font-mono text-sm font-bold',
                      i === 0 ? 'bg-emerald-900/40 text-emerald-400' : 'bg-zinc-800 text-zinc-500'
                    )}>{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-cyan-400">#{pr.prNumber}</span>
                        <span className="font-mono text-sm text-zinc-300">@{pr.author}</span>
                        {i === 0 && <span className="rounded bg-emerald-900/30 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">MOST READY</span>}
                      </div>
                      <p className="mt-0.5 truncate font-mono text-xs text-zinc-500">{pr.title}</p>
                    </div>
                    <span className={cn('flex-shrink-0 font-mono text-xs font-medium', r.color)}>
                      {r.icon} {r.label}
                    </span>
                  </div>
                  {/* Details row */}
                  <div className="mt-2 ml-10 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs">
                    {pr.lineRange && <span className="text-zinc-500">{pr.lineRange}</span>}
                    {patch && <span className="text-emerald-600">+{patch.additions}</span>}
                    {patch && <span className="text-red-500">-{patch.deletions}</span>}
                    {pr.lastPushedAt && (
                      <span className="text-zinc-600">
                        pushed {timeAgo(pr.lastPushedAt)}
                        {(() => {
                          const secs = Math.floor(Date.now() / 1000) - pr.lastPushedAt;
                          if (secs < 3600) return <span className="ml-1 text-amber-500">(active)</span>;
                          if (secs < 86400) return <span className="ml-1 text-zinc-600">(settling)</span>;
                          return null;
                        })()}
                      </span>
                    )}
                    {pr.reviewStatus === 'APPROVED' && pr.ciStatus === 'success' && (
                      <span className="text-emerald-500">approved + CI {'\u2713'}</span>
                    )}
                    {pr.isDraft && <span className="text-zinc-600">draft</span>}
                    {pr.ciStatus === 'failure' && <span className="text-red-400">CI {'\u2717'}</span>}
                    {pr.reviewStatus === 'CHANGES_REQUESTED' && <span className="text-orange-400">changes requested</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Conflict Resolution Plan ── */}
      {hasOverlaps && (
        <div>
          <SectionTitle>Conflict Resolution</SectionTitle>
          <div className="space-y-3">
            {data.overlaps.map((o, i) => {
              const strategy = resolutionStrategy(o, data.whosHere);
              return (
                <div key={i} className="rounded-xl border border-red-500/10 bg-red-500/5 p-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-mono text-sm font-bold text-red-400">
                      {o.authors.map(a => `@${a}`).join(' \u2229 ')}
                    </span>
                    <span className="font-mono text-xs text-red-400/80">
                      L{o.start}\u2013L{o.end} &middot; {o.end - o.start + 1} lines
                    </span>
                  </div>
                  <div className="rounded-lg bg-zinc-900/60 px-3 py-2.5">
                    <p className="font-mono text-sm text-zinc-300">{strategy}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── What-If Scenarios ── */}
      {data.whatIf.length > 0 && (
        <div>
          <SectionTitle>What Happens If</SectionTitle>
          <div className="space-y-3">
            {data.whatIf.map(s => (
              <div key={s.prNumber} className="rounded-xl border border-zinc-700/25 bg-zinc-800/25 p-4">
                <p className="font-mono text-sm text-zinc-200">
                  If <span className="font-semibold text-cyan-400">#{s.prNumber}</span> <span className="text-zinc-500">(@{s.author})</span> merges first:
                </p>
                <div className="mt-2 space-y-1">
                  {s.consequences.map((c, ci) => (
                    <p key={ci} className="flex items-start gap-2 font-mono text-sm text-zinc-400">
                      <span className="mt-0.5 text-zinc-600">{'\u2192'}</span>{c}
                    </p>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── File Health ── */}
      {(data.conflictHistory > 0 || data.churn.count90d > 0) && (
        <div>
          <SectionTitle>File Health</SectionTitle>
          <div className="flex gap-3">
            {data.conflictHistory > 0 && (
              <div className="flex-1 rounded-xl bg-orange-500/5 border border-orange-500/10 px-4 py-3 text-center">
                <p className="font-mono text-2xl font-bold text-orange-400">{data.conflictHistory}</p>
                <p className="font-mono text-[10px] text-zinc-500">conflicts / 30d</p>
              </div>
            )}
            {data.churn.count90d > 0 && (
              <div className="flex-1 rounded-xl bg-zinc-800/30 px-4 py-3 text-center">
                <p className="font-mono text-2xl font-bold text-zinc-300">{data.churn.count90d}</p>
                <p className="font-mono text-[10px] text-zinc-500">PRs merged / 90d</p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Empty state ── */}
      {data.whosHere.length <= 1 && !hasConflicts && data.conflictHistory === 0 && (
        <div className="flex flex-col items-center justify-center py-12 gap-3">
          <span className="text-3xl text-emerald-500">{'\u2713'}</span>
          <p className="font-mono text-base font-semibold text-emerald-400">ALL CLEAR</p>
          <p className="font-mono text-sm text-zinc-500">No merge conflicts or overlaps on this file</p>
        </div>
      )}
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// RIGHT CARD: File Intelligence
// ════════════════════════════════════════════════════════════════════════════

function RightCard({ data, onNavigate }: { data: FileDetail; onNavigate: (f: string) => void }) {
  return (
    <div className="p-5 space-y-6">
      {/* ── Who's Here ── */}
      {data.whosHere.length > 0 && (
        <div>
          <SectionTitle>Who&apos;s Here</SectionTitle>
          <div className="space-y-3">
            {data.whosHere.map(pr => (
              <div key={pr.prNumber} className="rounded-xl bg-zinc-800/40 p-4">
                <div className="flex items-center gap-2.5">
                  <div className={cn('size-2.5 flex-shrink-0 rounded-full',
                    pr.reviewStatus === 'APPROVED' ? 'bg-emerald-500' :
                    pr.isDraft ? 'bg-zinc-600' : pr.ciStatus === 'failure' ? 'bg-red-500' : 'bg-zinc-400'
                  )} />
                  <span className="font-mono text-base font-semibold text-cyan-400">#{pr.prNumber}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-sm text-zinc-200">{pr.title}</span>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2.5 pl-5">
                  <span className="font-mono text-sm text-zinc-300">@{pr.author}</span>
                  {pr.lineRange && <span className="font-mono text-xs text-zinc-500">{pr.lineRange}</span>}
                  {pr.isDraft && <Tag color="zinc">draft</Tag>}
                  {pr.reviewStatus === 'APPROVED' && <Tag color="green">approved</Tag>}
                  {pr.reviewStatus === 'CHANGES_REQUESTED' && <Tag color="red">changes req</Tag>}
                  {pr.ciStatus === 'success' && <span className="font-mono text-xs text-emerald-500">CI {'\u2713'}</span>}
                  {pr.ciStatus === 'failure' && <span className="font-mono text-xs text-red-400">CI {'\u2717'}</span>}
                  {pr.ciStatus === 'pending' && <span className="font-mono text-xs text-yellow-500">CI {'\u2026'}</span>}
                </div>
                {pr.lastPushedAt && (
                  <p className="mt-1.5 pl-5 font-mono text-xs text-zinc-600">
                    last pushed {timeAgo(pr.lastPushedAt)}
                    {(() => {
                      const s = Math.floor(Date.now() / 1000) - pr.lastPushedAt;
                      if (s < 3600) return <span className="ml-1.5 text-amber-500">actively changing</span>;
                      if (s < 86400) return <span className="ml-1.5 text-zinc-500">settling</span>;
                      return <span className="ml-1.5 text-zinc-600">stable</span>;
                    })()}
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Conflicts ── */}
      {data.conflicts.length > 0 && (
        <div>
          <SectionTitle>Conflicts</SectionTitle>
          <div className="space-y-3">
            {data.conflicts.map((c, i) => (
              <div key={i} className="rounded-xl border border-zinc-700/25 bg-zinc-800/25 p-4">
                <div className="flex items-center gap-2.5">
                  <span className={cn('font-mono text-sm font-bold', SEV_CLR[c.severity])}>{c.severity.toUpperCase()}</span>
                  <span className="font-mono text-sm text-zinc-300">
                    @{c.authorA} <span className="text-zinc-600">#{c.prA}</span>
                    {' \u2194 '}
                    @{c.authorB} <span className="text-zinc-600">#{c.prB}</span>
                  </span>
                </div>
                {c.reasons.length > 0 && (
                  <div className="mt-2 space-y-1">
                    {c.reasons.slice(0, 3).map((r, j) => (
                      <p key={j} className="font-mono text-xs leading-relaxed text-zinc-500">{r}</p>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Authority ── */}
      {data.authority.length > 0 && (
        <div>
          <SectionTitle>Authority</SectionTitle>
          <div className="space-y-2">
            {data.authority.map((a, i) => (
              <div key={a.author} className="flex items-center justify-between rounded-xl bg-zinc-800/30 px-4 py-2.5">
                <div className="flex items-center gap-2">
                  {i === 0 && <span className="text-base text-amber-500">{'\u2605'}</span>}
                  <span className={cn('font-mono text-sm', i === 0 ? 'font-semibold text-zinc-100' : 'text-zinc-400')}>@{a.author}</span>
                </div>
                <span className="font-mono text-xs text-zinc-500">{a.prCount} PRs · {a.linesChanged} lines</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Recent Activity ── */}
      {data.recentActivity.length > 0 && (
        <div>
          <SectionTitle>Recent Activity</SectionTitle>
          <div className="space-y-1.5">
            {data.recentActivity.map((a, i) => (
              <div key={`${a.prNumber}-${i}`} className="flex items-center gap-3 rounded-lg bg-zinc-800/25 px-3 py-2">
                <span className="font-mono text-sm text-zinc-300">@{a.author}</span>
                <span className="font-mono text-xs text-cyan-600">#{a.prNumber}</span>
                <span className="flex items-center gap-1 font-mono text-xs">
                  <span className="text-emerald-600">+{a.additions}</span>
                  <span className="text-red-500">-{a.deletions}</span>
                </span>
                <span className="ml-auto font-mono text-xs text-zinc-600">{timeAgo(a.mergedAt)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Decisions ── */}
      {data.decisions.length > 0 && (
        <div>
          <SectionTitle>Team Decisions</SectionTitle>
          <div className="space-y-2">
            {data.decisions.map((d, i) => (
              <div key={i} className="rounded-xl border border-zinc-700/20 bg-zinc-800/25 px-4 py-3">
                <p className="font-mono text-sm text-zinc-200">&ldquo;{d.title}&rdquo;</p>
                <p className="mt-1.5 font-mono text-xs text-zinc-500">
                  PR #{d.sourcePR}{d.sourceAuthor ? ` · @${d.sourceAuthor}` : ''} · {timeAgo(d.detectedAt)}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Changes With ── */}
      {data.changesWith.length > 0 && (
        <div>
          <SectionTitle>Changes With</SectionTitle>
          <div className="flex flex-wrap gap-2">
            {data.changesWith.map(f => (
              <button key={f.filePath} onClick={() => onNavigate(f.filePath)}
                className={cn('group rounded-lg border px-3 py-2 transition-all',
                  f.hasConflict ? 'border-orange-800/30 bg-orange-950/15 hover:bg-orange-950/25' : 'border-zinc-700/25 bg-zinc-800/30 hover:bg-zinc-800/60 hover:border-cyan-800/30'
                )}>
                <span className={cn('font-mono text-xs', f.hasConflict ? 'text-orange-400' : 'text-zinc-300 group-hover:text-cyan-400')}>
                  {f.hasConflict && '\u26A0 '}{shortName(f.filePath)}
                </span>
                {f.prCount > 1 && <span className="ml-1.5 font-mono text-[10px] text-zinc-600">{f.prCount}x</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Empty */}
      {data.whosHere.length === 0 && data.authority.length === 0 && (
        <div className="flex items-center justify-center py-12">
          <p className="font-mono text-sm text-zinc-600">No active data for this file</p>
        </div>
      )}
    </div>
  );
}

// ── Tag component ──────────────────────────────────────────────────────────

function Tag({ color, children }: { color: 'green' | 'red' | 'zinc'; children: React.ReactNode }) {
  const cls = color === 'green' ? 'bg-emerald-900/50 text-emerald-400' :
    color === 'red' ? 'bg-red-900/40 text-red-400' : 'bg-zinc-700 text-zinc-400';
  return <span className={cn('rounded-md px-2 py-0.5 font-mono text-[11px]', cls)}>{children}</span>;
}
