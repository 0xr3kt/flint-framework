import React, { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';

// ── Types (mirrors backend FileDetail) ─────────────────────────────────────

interface FileDetailPR {
  prNumber: number;
  author: string;
  title: string;
  branch: string;
  lineRange: string | null;
  isDraft: boolean;
  reviewStatus: string | null;
  ciStatus: string | null;
}

interface FileDetailConflict {
  severity: string;
  authorA: string;
  authorB: string;
  prA: number;
  prB: number;
  reasons: string[];
}

interface FileDetailAuthority {
  author: string;
  prCount: number;
  linesChanged: number;
}

interface FileDetailDecision {
  title: string;
  sourcePR: number;
  sourceAuthor: string | null;
  detectedAt: number;
}

interface FileDetail {
  filePath: string;
  status: { level: 'collision' | 'overlap' | 'shared' | 'clear'; label: string };
  whosHere: FileDetailPR[];
  conflicts: FileDetailConflict[];
  authority: FileDetailAuthority[];
  changesWith: string[];
  decision: FileDetailDecision | null;
}

// ── Helpers ────────────────────────────────────────────────────────────────

const STATUS_STYLES: Record<string, { bg: string; text: string; border: string; icon: string }> = {
  collision: { bg: 'bg-red-950/60', text: 'text-red-400', border: 'border-red-900/60', icon: '\u26A1' },
  overlap:   { bg: 'bg-orange-950/60', text: 'text-orange-400', border: 'border-orange-900/60', icon: '\u26A0\uFE0F' },
  shared:    { bg: 'bg-yellow-950/40', text: 'text-yellow-400', border: 'border-yellow-900/40', icon: '\uD83D\uDC65' },
  clear:     { bg: 'bg-emerald-950/40', text: 'text-emerald-400', border: 'border-emerald-900/40', icon: '\u2713' },
};

const SEV_CLR: Record<string, string> = { critical: 'text-red-400', high: 'text-orange-400', medium: 'text-yellow-400', low: 'text-zinc-400' };

function shortName(p: string) { return p.split('/').pop() ?? p; }

function timeAgo(ts: number): string {
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  const days = Math.floor(secs / 86400);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

function prStatusBadge(pr: FileDetailPR): React.ReactNode {
  if (pr.isDraft) return <span className="rounded bg-zinc-800 px-1 py-0.5 text-[9px] text-zinc-500">draft</span>;
  if (pr.reviewStatus === 'APPROVED') return <span className="rounded bg-emerald-950/60 px-1 py-0.5 text-[9px] text-emerald-400">approved</span>;
  if (pr.reviewStatus === 'CHANGES_REQUESTED') return <span className="rounded bg-red-950/60 px-1 py-0.5 text-[9px] text-red-400">changes req</span>;
  return null;
}

function ciStatusIcon(ci: string | null): React.ReactNode {
  if (ci === 'success') return <span className="text-[9px] text-emerald-500">CI \u2713</span>;
  if (ci === 'failure') return <span className="text-[9px] text-red-400">CI \u2717</span>;
  if (ci === 'pending') return <span className="text-[9px] text-yellow-500">CI \u2026</span>;
  return null;
}

// ── Component ──────────────────────────────────────────────────────────────

interface Props {
  fileId: string;
  repo: string;
  onClose: () => void;
  onNavigate: (fileId: string) => void;
}

export function NodeInspector({ fileId, repo, onClose, onNavigate }: Props) {
  const [data, setData] = useState<FileDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setLoading(true);
    setData(null);
    // Trigger slide-in
    requestAnimationFrame(() => setVisible(true));

    fetch(`/api/atlas/node-detail?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(fileId)}`)
      .then(r => r.json())
      .then((d: FileDetail) => { setData(d); setLoading(false); })
      .catch(() => setLoading(false));
  }, [fileId, repo]);

  const handleClose = () => {
    setVisible(false);
    setTimeout(onClose, 200);
  };

  const st = data ? STATUS_STYLES[data.status.level] ?? STATUS_STYLES.clear : STATUS_STYLES.clear;

  return (
    <div
      className={cn(
        'absolute right-0 top-0 z-30 flex h-full w-[340px] flex-col border-l border-zinc-800/80 bg-zinc-950/95 backdrop-blur-md transition-transform duration-200 ease-out',
        visible ? 'translate-x-0' : 'translate-x-full'
      )}
    >
      {/* Header */}
      <div className={cn('flex-shrink-0 border-b px-4 py-3', st.border)}>
        <div className="flex items-start justify-between">
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-[12px] font-semibold text-zinc-100">
              {shortName(fileId)}
            </p>
            <p className="mt-0.5 truncate font-mono text-[9px] text-zinc-600">{fileId}</p>
          </div>
          <button onClick={handleClose} className="ml-2 flex-shrink-0 rounded p-1 text-zinc-600 hover:bg-zinc-800 hover:text-zinc-300">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          </button>
        </div>
        {data && (
          <div className={cn('mt-2 inline-flex items-center gap-1.5 rounded px-2 py-1', st.bg)}>
            <span className="text-[11px]">{st.icon}</span>
            <span className={cn('font-mono text-[10px] font-bold tracking-wide', st.text)}>{data.status.label}</span>
          </div>
        )}
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto">
        {loading && (
          <div className="flex items-center justify-center py-12">
            <div className="size-4 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
          </div>
        )}

        {data && !loading && (
          <div className="space-y-0">
            {/* ── Who's Here ── */}
            {data.whosHere.length > 0 && (
              <Section title="WHO'S HERE">
                {data.whosHere.map(pr => (
                  <div key={pr.prNumber} className="group rounded-md px-3 py-2 hover:bg-zinc-900/60">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10px] text-cyan-500">#{pr.prNumber}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-zinc-300">{pr.title}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[10px] text-zinc-400">@{pr.author}</span>
                      {pr.lineRange && <span className="font-mono text-[9px] text-zinc-600">{pr.lineRange}</span>}
                      {prStatusBadge(pr)}
                      {ciStatusIcon(pr.ciStatus)}
                    </div>
                  </div>
                ))}
              </Section>
            )}

            {/* ── Conflicts ── */}
            {data.conflicts.length > 0 && (
              <Section title="CONFLICT">
                {data.conflicts.map((c, i) => (
                  <div key={i} className="px-3 py-2">
                    <div className="flex items-center gap-1.5">
                      <span className={cn('font-mono text-[10px] font-bold', SEV_CLR[c.severity] ?? 'text-zinc-400')}>
                        {c.severity.toUpperCase()}
                      </span>
                      <span className="font-mono text-[10px] text-zinc-400">
                        @{c.authorA} <span className="text-zinc-600">(#{c.prA})</span>
                        {' \u2194 '}
                        @{c.authorB} <span className="text-zinc-600">(#{c.prB})</span>
                      </span>
                    </div>
                    {c.reasons.length > 0 && (
                      <div className="mt-1 space-y-0.5">
                        {c.reasons.map((r, j) => (
                          <p key={j} className="font-mono text-[9px] text-zinc-500">{r}</p>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </Section>
            )}

            {/* ── Authority ── */}
            {data.authority.length > 0 && (
              <Section title="AUTHORITY">
                <div className="px-3 py-2 space-y-1.5">
                  {data.authority.map((a, i) => (
                    <div key={a.author} className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        {i === 0 && <span className="text-[9px] text-amber-500">{'\u2605'}</span>}
                        <span className={cn('font-mono text-[10px]', i === 0 ? 'text-zinc-200' : 'text-zinc-400')}>
                          @{a.author}
                        </span>
                      </div>
                      <span className="font-mono text-[9px] text-zinc-600">
                        {a.prCount} PR{a.prCount !== 1 ? 's' : ''} · {a.linesChanged}L
                      </span>
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {/* ── Changes With ── */}
            {data.changesWith.length > 0 && (
              <Section title="CHANGES WITH">
                <div className="flex flex-wrap gap-1 px-3 py-2">
                  {data.changesWith.slice(0, 8).map(f => (
                    <button
                      key={f}
                      onClick={() => onNavigate(f)}
                      className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-cyan-400"
                    >
                      {shortName(f)}
                    </button>
                  ))}
                  {data.changesWith.length > 8 && (
                    <span className="px-1 py-0.5 font-mono text-[9px] text-zinc-600">
                      +{data.changesWith.length - 8} more
                    </span>
                  )}
                </div>
              </Section>
            )}

            {/* ── Decision ── */}
            {data.decision && (
              <Section title="DECISION">
                <div className="px-3 py-2">
                  <p className="font-mono text-[10px] text-zinc-300">"{data.decision.title}"</p>
                  <p className="mt-1 font-mono text-[9px] text-zinc-600">
                    PR #{data.decision.sourcePR}
                    {data.decision.sourceAuthor && ` · @${data.decision.sourceAuthor}`}
                    {' · '}{timeAgo(data.decision.detectedAt)}
                  </p>
                </div>
              </Section>
            )}

            {/* Empty state */}
            {data.whosHere.length === 0 && data.conflicts.length === 0 && data.authority.length === 0 && (
              <div className="px-4 py-8 text-center">
                <p className="font-mono text-[10px] text-zinc-600">No active PRs touching this file</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Section wrapper ────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-zinc-800/40">
      <p className="px-3 pb-1 pt-3 font-mono text-[9px] font-semibold uppercase tracking-[0.15em] text-zinc-600">
        {title}
      </p>
      {children}
    </div>
  );
}
