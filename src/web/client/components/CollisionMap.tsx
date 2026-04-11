import React from 'react';
import { cn } from '@/lib/utils';

interface RangeEntry {
  author: string;
  prNumber: number;
  start: number;
  end: number;
  isDraft: boolean;
  reviewStatus: string | null;
}

interface Props {
  ranges: RangeEntry[];
  fileMax?: number;
}

const AUTHOR_COLORS: Record<number, { fill: string; text: string; label: string }> = {
  0: { fill: '#0e7490', text: 'text-cyan-400', label: '#22d3ee' },
  1: { fill: '#7c3aed', text: 'text-violet-400', label: '#a78bfa' },
  2: { fill: '#0d9488', text: 'text-teal-400', label: '#2dd4bf' },
  3: { fill: '#b45309', text: 'text-amber-500', label: '#f59e0b' },
  4: { fill: '#be185d', text: 'text-pink-500', label: '#ec4899' },
};

function getColor(idx: number) {
  return AUTHOR_COLORS[idx % Object.keys(AUTHOR_COLORS).length]!;
}

export function CollisionMap({ ranges, fileMax: fm }: Props) {
  if (ranges.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <p className="font-mono text-sm text-zinc-500">No line range data available</p>
      </div>
    );
  }

  const fileMax = fm ?? Math.max(...ranges.map(r => r.end), 100);
  const authors = [...new Set(ranges.map(r => r.author))];

  // Find overlaps
  const overlaps: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ranges.length; i++) {
    for (let j = i + 1; j < ranges.length; j++) {
      const a = ranges[i]!, b = ranges[j]!;
      if (a.author === b.author) continue;
      const oStart = Math.max(a.start, b.start);
      const oEnd = Math.min(a.end, b.end);
      if (oStart <= oEnd) overlaps.push({ start: oStart, end: oEnd });
    }
  }

  const barH = 260;
  const colW = 44;
  const leftMargin = 52;
  const gap = 6;
  const hasOverlap = overlaps.length > 0;
  const totalW = leftMargin + authors.length * (colW + gap) + (hasOverlap ? colW + gap * 2 : 0);

  const toY = (line: number) => (line / fileMax) * barH;

  // Tick lines at nice intervals
  const ticks = [0, Math.round(fileMax * 0.25), Math.round(fileMax * 0.5), Math.round(fileMax * 0.75), fileMax];

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 flex items-center justify-center px-4 py-3">
        <svg width={totalW} height={barH + 40} className="overflow-visible">
          {/* Tick lines + labels */}
          {ticks.map(line => (
            <g key={line}>
              <line x1={leftMargin - 6} y1={toY(line)} x2={totalW} y2={toY(line)} stroke="#3f3f46" strokeWidth={0.5} strokeDasharray="3,4" />
              <text x={leftMargin - 10} y={toY(line) + 4} textAnchor="end" fill="#71717a" fontSize={11} fontFamily="JetBrains Mono, monospace">
                L{line}
              </text>
            </g>
          ))}

          {/* Author columns */}
          {authors.map((author, colIdx) => {
            const col = getColor(colIdx);
            const x = leftMargin + colIdx * (colW + gap);
            const authorRanges = ranges.filter(r => r.author === author);
            return (
              <g key={author}>
                <rect x={x} y={0} width={colW} height={barH} rx={6} fill="#18181b" stroke="#27272a" strokeWidth={0.5} />
                {authorRanges.map((r, i) => {
                  const y = toY(r.start);
                  const h = Math.max(toY(r.end) - y, 6);
                  return (
                    <rect key={i} x={x + 3} y={y} width={colW - 6} height={h} rx={4} fill={col.fill} opacity={0.75}>
                      <animate attributeName="opacity" values="0.6;0.85;0.6" dur="3s" repeatCount="indefinite" />
                    </rect>
                  );
                })}
                <text x={x + colW / 2} y={barH + 18} textAnchor="middle" fill={col.label} fontSize={11} fontFamily="JetBrains Mono, monospace" fontWeight="600">
                  @{author.length > 7 ? author.slice(0, 6) + '..' : author}
                </text>
              </g>
            );
          })}

          {/* Overlap column */}
          {hasOverlap && (() => {
            const x = leftMargin + authors.length * (colW + gap) + gap;
            return (
              <g>
                <rect x={x} y={0} width={colW} height={barH} rx={6} fill="#18181b" stroke="#27272a" strokeWidth={0.5} />
                {overlaps.map((o, i) => {
                  const y = toY(o.start);
                  const h = Math.max(toY(o.end) - y, 6);
                  return (
                    <rect key={i} x={x + 3} y={y} width={colW - 6} height={h} rx={4} fill="#dc2626" opacity={0.75}>
                      <animate attributeName="opacity" values="0.4;1;0.4" dur="1.5s" repeatCount="indefinite" />
                    </rect>
                  );
                })}
                <text x={x + colW / 2} y={barH + 18} textAnchor="middle" fill="#ef4444" fontSize={10} fontFamily="JetBrains Mono, monospace" fontWeight="700">
                  OVERLAP
                </text>
              </g>
            );
          })()}
        </svg>
      </div>

      {/* Legend */}
      <div className="flex-shrink-0 border-t border-zinc-700/30 px-4 py-3">
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {authors.map((a, i) => {
            const col = getColor(i);
            const r = ranges.find(rr => rr.author === a)!;
            return (
              <div key={a} className="flex items-center gap-2">
                <span className="inline-block size-2.5 rounded" style={{ background: col.fill }} />
                <span className={cn('font-mono text-xs', col.text)}>@{a}</span>
                <span className="font-mono text-[11px] text-zinc-500">L{r.start}\u2013L{r.end}</span>
              </div>
            );
          })}
          {overlaps.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="inline-block size-2.5 rounded bg-red-600" />
              <span className="font-mono text-xs text-red-400">
                OVERLAP {overlaps.reduce((s, o) => s + o.end - o.start + 1, 0)} lines
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
