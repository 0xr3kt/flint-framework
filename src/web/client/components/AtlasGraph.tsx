import React, { useRef, useEffect, useState, useCallback } from 'react';
import { cn } from '@/lib/utils';
import { FileInspectorLayout } from '@/components/FileInspectorLayout';

interface AtlasNode {
  id: string; dir: string; active_prs: number; authors: string[];
  churn: number; conflict_severity: string | null;
  ownership: Array<{ author: string; weight: number }>;
  line_ranges: Record<string, Array<[number, number]>>;
}
interface AtlasEdge {
  source: string; target: string; type: 'co-change' | 'conflict';
  weight: number; pr_numbers: number[]; severity?: string; reasons?: string[];
}
interface AtlasGraphData {
  nodes: AtlasNode[]; edges: AtlasEdge[];
  meta: { total_files: number; total_prs: number; total_conflicts: number };
}
interface GNode { id: string; name: string; val: number; color: string; _atlas: AtlasNode; x?: number; y?: number; z?: number; fx?: number; fy?: number; fz?: number; }
interface GLink { source: string | GNode; target: string | GNode; color: string; width: number; _type: string; _id: string; }

function shortName(id: string) { return id.split('/').pop() ?? id; }
const SEV_CLR: Record<string, string> = { critical: '#f87171', high: '#fb923c', medium: '#facc15', low: '#a1a1aa' };
const SEV_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function nColor(n: AtlasNode): string {
  if (n.conflict_severity && SEV_CLR[n.conflict_severity]) return SEV_CLR[n.conflict_severity];
  return n.active_prs > 0 ? '#94a3b8' : '#52525b';
}

// Node size: min 5, max 25. Scales with churn using sqrt for natural area-proportional sizing
function nSize(churn: number, maxChurn: number): number {
  const normalized = Math.sqrt(churn + 1) / Math.sqrt(maxChurn + 1); // 0 to 1
  return 5 + normalized * 20; // 5 to 25
}

export default function AtlasGraph({ repo }: { repo: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graphRef = useRef<any>(null);
  const [mode, setMode] = useState<'2d' | '3d'>('2d');
  const [inspectedFile, setInspectedFile] = useState<string | null>(null);
  const [graphData, setGraphData] = useState<AtlasGraphData | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [repelForce, setRepelForce] = useState(50);
  const [linkDist, setLinkDist] = useState(50);

  // Highlight state — used by hover AND conflict filter
  const hlNodes = useRef(new Set<string>());
  const hlLinks = useRef(new Set<GLink>());
  const [activeFilter, setActiveFilter] = useState<string | null>(null); // null | 'all' | severity

  // Conflict list derived from data
  const conflicts = graphData?.edges.filter(e => e.type === 'conflict') ?? [];
  const conflictNodes = new Set(conflicts.flatMap(c => [c.source, c.target]));

  // ── Fetch data once ──
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/atlas?repo=${encodeURIComponent(repo)}`)
      .then(r => r.json())
      .then((data: AtlasGraphData) => { if (!cancelled) setGraphData(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [repo]);

  // ── Apply conflict filter ──
  const applyFilter = useCallback((filter: string | null) => {
    setActiveFilter(filter);
    hlNodes.current.clear();
    hlLinks.current.clear();

    if (filter && graphData) {
      const relevantEdges = filter === 'all'
        ? graphData.edges.filter(e => e.type === 'conflict')
        : graphData.edges.filter(e => e.type === 'conflict' && e.severity === filter);

      for (const e of relevantEdges) {
        hlNodes.current.add(e.source);
        hlNodes.current.add(e.target);
      }
    }
    // Force re-render
    graphRef.current?.nodeColor?.(graphRef.current.nodeColor());
    graphRef.current?.linkColor?.(graphRef.current.linkColor());
  }, [graphData]);

  // ── Create graph ──
  useEffect(() => {
    if (!graphData || !containerRef.current) return;
    const el = containerRef.current;
    let dead = false;

    const is3D = mode === '3d';
    const max = Math.max(...graphData.nodes.map(n => n.churn), 1);
    const gNodes: GNode[] = graphData.nodes.map(n => ({
      id: n.id, name: shortName(n.id),
      val: nSize(n.churn, max),
      color: nColor(n), _atlas: n,
    }));
    const gLinks: GLink[] = graphData.edges.map((e, i) => ({
      source: e.source, target: e.target,
      color: e.type === 'conflict' ? '#fb923c' : '#71717a',
      width: e.type === 'conflict' ? (is3D ? 3 : 2) : (is3D ? 1.5 : 0.8),
      _type: e.type, _id: `${i}`,
    }));

    async function create() {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lib: any = is3D ? (await import('3d-force-graph')).default : (await import('force-graph')).default;
      if (dead) return;

      el.innerHTML = '';

      const g = lib()(el)
        .graphData({ nodes: gNodes, links: gLinks })
        .backgroundColor('#0a0a0a')
        .width(el.clientWidth)
        .height(el.clientHeight)
        .nodeRelSize(is3D ? 6 : 6)
        .nodeVal((n: GNode) => n.val)
        .nodeColor((n: GNode) => {
          if (hlNodes.current.size === 0) return n.color;
          return hlNodes.current.has(n.id) ? n.color : '#1a1a1a';
        })
        .nodeLabel((n: GNode) => {
          const sev = n._atlas.conflict_severity
            ? ` <span style="color:${SEV_CLR[n._atlas.conflict_severity]};font-weight:bold">${n._atlas.conflict_severity.toUpperCase()}</span>` : '';
          return `<div style="font-family:JetBrains Mono,monospace;font-size:13px;color:#e4e4e7;background:#18181b;padding:6px 10px;border-radius:6px;border:1px solid #333;line-height:1.6">
            <b>${n.name}</b>${sev}<br>
            <span style="color:#71717a;font-size:11px">${n.id}</span><br>
            <span style="color:#06b6d4;font-size:11px">${n._atlas.active_prs} PRs · +${n._atlas.churn} lines</span>
            <span style="color:#52525b;font-size:11px"> · ${n._atlas.authors.map(a => '@' + a).join(', ')}</span>
          </div>`;
        })
        .linkColor((l: GLink) => {
          if (hlLinks.current.size > 0) return hlLinks.current.has(l) ? '#d4d4d8' : '#1a1a1a';
          if (hlNodes.current.size > 0) {
            const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
            const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
            return (hlNodes.current.has(s) && hlNodes.current.has(t)) ? l.color : '#1a1a1a';
          }
          return l.color;
        })
        .linkWidth((l: GLink) => hlLinks.current.has(l) ? 3 : l.width)
        .linkDirectionalParticles((l: GLink) => hlLinks.current.has(l) ? 4 : 0)
        .linkDirectionalParticleSpeed(0.006)
        .linkDirectionalParticleWidth(3)
        .linkDirectionalParticleColor(() => '#06b6d4')
        .onNodeHover((node: GNode | null) => {
          if (activeFilter) return;
          hlNodes.current.clear(); hlLinks.current.clear();
          if (node) {
            hlNodes.current.add(node.id);
            gLinks.forEach(l => {
              const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
              const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
              if (s === node.id) { hlNodes.current.add(t); hlLinks.current.add(l); }
              if (t === node.id) { hlNodes.current.add(s); hlLinks.current.add(l); }
            });
          }
          el.style.cursor = node ? 'grab' : 'default';
          // Force 3D to re-evaluate color/width functions
          g.nodeColor(g.nodeColor());
          g.linkColor(g.linkColor());
          g.linkWidth(g.linkWidth());
          g.linkDirectionalParticles(g.linkDirectionalParticles());
        })
        .onNodeClick((n: GNode) => setInspectedFile(prev => prev === n.id ? null : n.id))
        .onNodeDragEnd((n: GNode) => { n.fx = n.x; n.fy = n.y; if (is3D) n.fz = n.z; })
        .onBackgroundClick(() => { setInspectedFile(null); if (activeFilter) { setActiveFilter(null); hlNodes.current.clear(); hlLinks.current.clear(); } });

      // 2D labels
      if (!is3D) {
        g.nodeCanvasObjectMode(() => 'after')
          .nodeCanvasObject((node: GNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
            const fontSize = 12 / globalScale;
            ctx.font = `${fontSize}px JetBrains Mono, monospace`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            const dimmed = hlNodes.current.size > 0 && !hlNodes.current.has(node.id);
            ctx.fillStyle = dimmed ? '#333' : '#e4e4e7';
            const r = Math.sqrt(node.val) * 6;
            ctx.fillText(node.name, (node.x ?? 0) + r + 2, node.y ?? 0);
            if (node._atlas.conflict_severity && !dimmed) {
              const tw = ctx.measureText(node.name).width;
              ctx.fillStyle = SEV_CLR[node._atlas.conflict_severity] ?? '#aaa';
              ctx.font = `bold ${fontSize * 0.75}px JetBrains Mono, monospace`;
              ctx.fillText(node._atlas.conflict_severity.toUpperCase(), (node.x ?? 0) + r + tw + 5, node.y ?? 0);
            }
          });
      }

      // Forces
      if (g.d3Force) {
        const ch = g.d3Force('charge');
        if (ch) ch.strength(-(30 + repelForce * 3));
        const lk = g.d3Force('link');
        if (lk) lk.distance(60 + linkDist * 2.5);
      }

      graphRef.current = g;

      // 3D overlay labels
      if (is3D) {
        const T = await import('three');
        if (dead) return;
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden';
        el.appendChild(overlay);

        const labelEls: HTMLDivElement[] = [];
        for (const n of gNodes) {
          const lbl = document.createElement('div');
          lbl.style.cssText = "position:absolute;font-family:'JetBrains Mono',monospace;font-size:11px;color:#d4d4d8;white-space:nowrap;pointer-events:none;will-change:transform,opacity";
          let html = n.name;
          if (n._atlas.conflict_severity) html += ` <span style="color:${SEV_CLR[n._atlas.conflict_severity]};font-weight:bold;font-size:9px">${n._atlas.conflict_severity.toUpperCase()}</span>`;
          lbl.innerHTML = html;
          overlay.appendChild(lbl);
          labelEls.push(lbl);
        }

        const vec = new T.Vector3();
        let lRaf = 0;
        function updateLabels() {
          lRaf = requestAnimationFrame(updateLabels);
          const cam = g.camera?.();
          if (!cam) return;
          const w = el.clientWidth, h = el.clientHeight;
          for (let i = 0; i < gNodes.length; i++) {
            const n = gNodes[i];
            if (n.x == null) { labelEls[i].style.opacity = '0'; continue; }
            vec.set(n.x, n.y ?? 0, n.z ?? 0).project(cam);
            if (vec.z > 1) { labelEls[i].style.opacity = '0'; continue; }
            const sx = (vec.x * 0.5 + 0.5) * w, sy = (-vec.y * 0.5 + 0.5) * h;
            if (sx < -50 || sx > w + 50 || sy < -20 || sy > h + 20) { labelEls[i].style.opacity = '0'; continue; }
            const r = Math.sqrt(n.val) * 6;
            const dimmed = hlNodes.current.size > 0 && !hlNodes.current.has(n.id);
            labelEls[i].style.transform = `translate(${sx + r + 4}px,${sy - 7}px)`;
            labelEls[i].style.opacity = dimmed ? '0.15' : '0.9';
          }
        }
        updateLabels();
        const origD = g._destructor;
        g._destructor = () => { cancelAnimationFrame(lRaf); overlay.remove(); origD?.(); };
      }

      const ro = new ResizeObserver(() => { if (!dead) g.width(el.clientWidth).height(el.clientHeight); });
      ro.observe(el);
      return () => ro.disconnect();
    }

    let roCleanup: (() => void) | undefined;
    create().then(c => { roCleanup = c ?? undefined; });

    return () => {
      dead = true; roCleanup?.();
      if (graphRef.current?._destructor) graphRef.current._destructor();
      graphRef.current = null; el.innerHTML = '';
    };
  }, [graphData, mode]);

  // ── Update forces on slider ──
  useEffect(() => {
    const g = graphRef.current;
    if (!g?.d3Force) return;
    const ch = g.d3Force('charge'); if (ch) ch.strength(-(30 + repelForce * 3));
    const lk = g.d3Force('link'); if (lk) lk.distance(60 + linkDist * 2.5);
    if (g.d3ReheatSimulation) g.d3ReheatSimulation();
  }, [repelForce, linkDist]);

  // ── Unique conflicts for the filter panel ──
  const uniqueConflicts: Array<{ source: string; target: string; severity: string; files: string[] }> = [];
  if (graphData) {
    const seen = new Set<string>();
    for (const e of graphData.edges) {
      if (e.type !== 'conflict') continue;
      const key = [e.source, e.target].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueConflicts.push({ source: e.source, target: e.target, severity: e.severity ?? 'low', files: [e.source, e.target] });
    }
    uniqueConflicts.sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9));
  }

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0a0a0a]">
      <div ref={containerRef} className="absolute inset-0" />

      {!graphData && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0a0a0a]">
          <div className="flex flex-col items-center gap-3">
            <div className="size-6 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
            <span className="font-mono text-xs text-zinc-500">loading atlas</span>
          </div>
        </div>
      )}

      {/* Top bar */}
      <div className="absolute left-3 top-3 z-10 flex items-center gap-2">
        <div className="flex overflow-hidden rounded border border-zinc-800 bg-zinc-950/90 backdrop-blur-sm">
          <button onClick={() => setMode('2d')} className={cn('px-2.5 py-1 font-mono text-[10px]', mode === '2d' ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>2D</button>
          <button onClick={() => setMode('3d')} className={cn('px-2.5 py-1 font-mono text-[10px]', mode === '3d' ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>3D</button>
        </div>
        <button onClick={() => setShowSettings(s => !s)} className={cn('rounded border border-zinc-800 bg-zinc-950/90 px-2 py-1 font-mono text-[10px] backdrop-blur-sm', showSettings ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>settings</button>
        {graphData && <span className="font-mono text-[10px] text-zinc-600">{graphData.meta.total_files} files · {graphData.edges.length} links</span>}
      </div>

      {/* Settings */}
      {showSettings && (
        <div className="absolute left-3 top-12 z-20 w-52 rounded-lg border border-zinc-800 bg-zinc-950/95 px-3 py-3 backdrop-blur-sm">
          <p className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-zinc-500">Forces</p>
          {[{ label: 'Repel', value: repelForce, set: setRepelForce }, { label: 'Link dist', value: linkDist, set: setLinkDist }].map(({ label, value, set }) => (
            <div key={label} className="mb-2">
              <div className="flex justify-between"><span className="font-mono text-[10px] text-zinc-400">{label}</span><span className="font-mono text-[9px] text-zinc-600">{value}</span></div>
              <input type="range" min={0} max={100} value={value} onChange={e => set(parseInt(e.target.value))}
                className="mt-1 h-1 w-full cursor-pointer appearance-none rounded-full bg-zinc-800 accent-zinc-400 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-zinc-300" />
            </div>
          ))}
        </div>
      )}

      {/* ── Conflict filter panel (right side) ── */}
      {graphData && uniqueConflicts.length > 0 && (
        <div className="absolute right-3 top-3 z-10 w-64 rounded-lg border border-zinc-800 bg-zinc-950/95 backdrop-blur-sm">
          <div className="flex items-center justify-between border-b border-zinc-800/50 px-3 py-2">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-zinc-500">Conflicts</span>
            <button
              onClick={() => applyFilter(activeFilter === 'all' ? null : 'all')}
              className={cn('rounded px-2 py-0.5 font-mono text-[10px] transition-colors',
                activeFilter === 'all' ? 'bg-orange-500/20 text-orange-400' : 'text-zinc-500 hover:text-zinc-300')}
            >{activeFilter === 'all' ? 'clear' : 'show all'}</button>
          </div>
          <div className="max-h-64 overflow-y-auto p-1.5">
            {uniqueConflicts.map((c, i) => {
              const isActive = activeFilter === c.severity || activeFilter === 'all';
              return (
                <button
                  key={i}
                  onClick={() => {
                    if (activeFilter === c.severity) { applyFilter(null); return; }
                    hlNodes.current.clear(); hlLinks.current.clear();
                    hlNodes.current.add(c.source); hlNodes.current.add(c.target);
                    setActiveFilter(c.severity);
                    graphRef.current?.nodeColor?.(graphRef.current.nodeColor());
                    graphRef.current?.linkColor?.(graphRef.current.linkColor());
                  }}
                  className={cn('flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors',
                    isActive ? 'bg-zinc-800/80' : 'hover:bg-zinc-900')}
                >
                  <span className={cn('inline-block size-2 rounded-full flex-shrink-0',
                    c.severity === 'critical' ? 'bg-red-500' : c.severity === 'high' ? 'bg-orange-500' : c.severity === 'medium' ? 'bg-yellow-500' : 'bg-zinc-500')} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-[10px] font-bold" style={{ color: SEV_CLR[c.severity] }}>{c.severity.toUpperCase()}</span>
                    </div>
                    <p className="truncate font-mono text-[9px] text-zinc-500">{shortName(c.source)} ↔ {shortName(c.target)}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Bottom hint */}
      <div className="absolute bottom-3 left-3 z-10 rounded border border-zinc-800/50 bg-zinc-950/80 px-2 py-1.5 font-mono text-[10px] text-zinc-600 backdrop-blur-sm">
        hover: highlight · click: details · drag: pin · bg click: clear filter
      </div>

      {/* 4-Card Inspector Layout */}
      {inspectedFile && (
        <FileInspectorLayout
          fileId={inspectedFile}
          repo={repo}
          onClose={() => setInspectedFile(null)}
          onNavigate={(targetFile) => {
            setInspectedFile(targetFile);
            const g = graphRef.current;
            if (g) {
              const { nodes } = g.graphData();
              const target = nodes.find((n: GNode) => n.id === targetFile);
              if (target) {
                if (mode === '3d' && g.cameraPosition) {
                  g.cameraPosition({ x: (target.x ?? 0) + 80, y: target.y ?? 0, z: (target.z ?? 0) + 80 }, target, 800);
                } else if (g.centerAt && g.zoom) {
                  g.centerAt(target.x ?? 0, target.y ?? 0, 600);
                  g.zoom(3, 600);
                }
              }
            }
          }}
        />
      )}
    </div>
  );
}
