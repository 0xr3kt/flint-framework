import React, { useRef, useEffect, useState, useCallback } from 'react';
import { cn } from '@/lib/utils';
import { FileInspectorLayout } from '@/components/FileInspectorLayout';

// ── Types ──

interface CGNode {
  id: number; name: string; kind: string; filePath: string;
  dir: string; startLine: number; endLine: number; isExported: number;
  callerCount: number; calleeCount: number;
}
interface CGEdge {
  source: number; target: number; type: string; confidence: number;
}
interface CGData { nodes: CGNode[]; edges: CGEdge[]; }

interface PRFile {
  file_path: string; pr_number: number; author_login: string;
  branch: string; additions: number; deletions: number;
}
interface ConflictFile {
  file_path: string; severity: string; branch_a: string; branch_b: string;
  author_a: string; author_b: string;
}
interface AtlasOverlay {
  pr_files: PRFile[];
  conflicts: ConflictFile[];
  total_prs: number;
}

interface GNode {
  id: string; name: string; val: number; color: string;
  _kind: string; _file: string; _conn: number;
  _prActive: boolean; _conflictSev: string | null; _prAuthors: string[];
  x?: number; y?: number; fx?: number; fy?: number;
}
interface GLink {
  source: string | GNode; target: string | GNode;
  color: string; width: number; _type: string;
}

function shortName(id: string) { return id.split('/').pop() ?? id; }

// Monochrome palette — base state
const MONO = {
  node: '#3f3f46',        // zinc-700
  nodeDim: '#27272a',     // zinc-800
  edge: '#27272a',        // zinc-800 (very subtle)
  edgeDim: '#18181b',     // zinc-900
  label: '#52525b',       // zinc-600
  labelDim: '#27272a',    // zinc-800
};

// Activity overlay colors
const ACTIVITY = {
  prNode: '#22d3ee',      // cyan-400 — files in active PRs
  prEdge: '#164e63',      // cyan-900 — edges between PR files
  prGlow: '#06b6d4',      // cyan-500
};

const SEV_CLR: Record<string, string> = {
  critical: '#ef4444', high: '#f97316', medium: '#eab308', low: '#a1a1aa'
};
const SEV_GLOW: Record<string, string> = {
  critical: '#dc2626', high: '#ea580c', medium: '#ca8a04', low: '#71717a'
};

export default function AtlasGraph({ repo }: { repo: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<any>(null);
  const [codeData, setCodeData] = useState<CGData | null>(null);
  const [overlay, setOverlay] = useState<AtlasOverlay | null>(null);
  const [inspectedFile, setInspectedFile] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [repelForce, setRepelForce] = useState(50);
  const [linkDist, setLinkDist] = useState(50);

  const hlNodes = useRef(new Set<string>());
  const hlLinks = useRef(new Set<GLink>());

  // ── Fetch code graph + PR overlay ──
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch(`/api/code-graph?repo=${encodeURIComponent(repo)}`).then(r => r.json()),
      fetch(`/api/atlas/overlay?repo=${encodeURIComponent(repo)}`).then(r => r.json()).catch(() => ({ pr_files: [], conflicts: [], total_prs: 0 })),
    ]).then(([code, ov]: [CGData, AtlasOverlay]) => {
      if (!cancelled) { setCodeData(code); setOverlay(ov); }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [repo]);

  // ── Build graph ──
  useEffect(() => {
    if (!codeData || !containerRef.current) return;
    const el = containerRef.current;
    let dead = false;

    // Build PR lookup sets
    const prFileSet = new Set<string>();
    const prFileAuthors = new Map<string, Set<string>>();
    const prFilePRCount = new Map<string, number>();
    const conflictFileMap = new Map<string, string>(); // file → worst severity

    if (overlay) {
      for (const pf of overlay.pr_files) {
        prFileSet.add(pf.file_path);
        if (!prFileAuthors.has(pf.file_path)) prFileAuthors.set(pf.file_path, new Set());
        prFileAuthors.get(pf.file_path)!.add(pf.author_login);
        prFilePRCount.set(pf.file_path, (prFilePRCount.get(pf.file_path) ?? 0) + 1);
      }
      const sevRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
      for (const cf of overlay.conflicts) {
        const existing = conflictFileMap.get(cf.file_path);
        if (!existing || (sevRank[cf.severity] ?? 9) < (sevRank[existing] ?? 9)) {
          conflictFileMap.set(cf.file_path, cf.severity);
        }
      }
    }

    // Map symbol IDs to files for checking PR membership
    const symbolFileMap = new Map<number, string>();
    for (const s of codeData.nodes) symbolFileMap.set(s.id, s.filePath);

    // Check if a symbol is in an active PR file
    function isSymbolInPR(sym: CGNode): boolean {
      return prFileSet.has(sym.filePath);
    }
    function getSymbolConflict(sym: CGNode): string | null {
      return conflictFileMap.get(sym.filePath) ?? null;
    }

    // Connection count per symbol
    const connCount = new Map<number, number>();
    for (const r of codeData.edges) {
      connCount.set(r.source, (connCount.get(r.source) ?? 0) + 1);
      connCount.set(r.target, (connCount.get(r.target) ?? 0) + 1);
    }

    // Build nodes — monochrome base, colored by activity
    const symMap = new Map<number, CGNode>();
    for (const s of codeData.nodes) symMap.set(s.id, s);

    const gNodes: GNode[] = codeData.nodes.map(s => {
      const conn = connCount.get(s.id) ?? 0;
      const inPR = isSymbolInPR(s);
      const conflictSev = getSymbolConflict(s);
      const authors = [...(prFileAuthors.get(s.filePath) ?? [])];

      let color = MONO.node;
      if (conflictSev) color = SEV_CLR[conflictSev] ?? MONO.node;
      else if (inPR) color = ACTIVITY.prNode;

      return {
        id: String(s.id), name: s.name, val: 2 + conn / 2,
        color, _kind: s.kind, _file: s.filePath, _conn: conn,
        _prActive: inPR, _conflictSev: conflictSev, _prAuthors: authors,
      };
    });

    // Build edges — only calls + imports, monochrome unless between PR files
    const gLinks: GLink[] = codeData.edges
      .filter(r => r.type === 'calls' || r.type === 'imports')
      .map(r => {
        const srcFile = symbolFileMap.get(r.source);
        const tgtFile = symbolFileMap.get(r.target);
        const bothInPR = srcFile && tgtFile && prFileSet.has(srcFile) && prFileSet.has(tgtFile);
        const hasConflict = srcFile && tgtFile && (conflictFileMap.has(srcFile) || conflictFileMap.has(tgtFile));

        let color = MONO.edge;
        let width = 0.3;
        if (hasConflict) { color = SEV_CLR[conflictFileMap.get(srcFile!) ?? conflictFileMap.get(tgtFile!) ?? 'low'] + '40'; width = 0.8; }
        else if (bothInPR) { color = ACTIVITY.prEdge; width = 0.6; }

        return {
          source: String(r.source), target: String(r.target),
          color, width, _type: r.type,
        };
      });

    // Directory clustering
    const dirMap = new Map<string, { x: number; y: number }>();
    const dirs = [...new Set(codeData.nodes.map(s => {
      const parts = s.filePath.split('/');
      return parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
    }))];
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    dirs.forEach((d, i) => {
      const r = 200 + Math.sqrt(i) * 120;
      const theta = i * goldenAngle;
      dirMap.set(d, { x: r * Math.cos(theta), y: r * Math.sin(theta) });
    });

    async function create() {
      const lib: any = (await import('force-graph')).default;
      if (dead) return;
      el.innerHTML = '';

      const g = lib()(el)
        .graphData({ nodes: gNodes, links: gLinks })
        .backgroundColor('#0a0a0a')
        .width(el.clientWidth)
        .height(el.clientHeight)
        .nodeRelSize(6)
        .nodeVal((n: GNode) => n.val)
        .nodeColor((n: GNode) => {
          if (hlNodes.current.size === 0) return n.color;
          return hlNodes.current.has(n.id) ? n.color : MONO.nodeDim;
        })
        .nodeLabel((n: GNode) => {
          const prTag = n._prActive
            ? `<span style="color:${n._conflictSev ? SEV_CLR[n._conflictSev] : '#22d3ee'};font-weight:bold">${n._conflictSev ? n._conflictSev.toUpperCase() + ' CONFLICT' : 'ACTIVE PR'}</span><br>`
            : '';
          const authors = n._prAuthors.length > 0 ? `<span style="color:#06b6d4;font-size:10px">${n._prAuthors.map(a => '@' + a).join(', ')}</span><br>` : '';
          return `<div style="font-family:JetBrains Mono,monospace;font-size:12px;color:#d4d4d8;background:#18181b;padding:6px 10px;border-radius:6px;border:1px solid ${n._conflictSev ? SEV_CLR[n._conflictSev] : n._prActive ? '#164e63' : '#333'};line-height:1.6">
            ${prTag}<b>${n.name}</b> <span style="color:#52525b;font-size:10px">${n._kind}</span><br>
            <span style="color:#3f3f46;font-size:10px">${n._file}</span><br>
            ${authors}<span style="color:#52525b;font-size:10px">${n._conn} connections</span>
          </div>`;
        })
        .linkColor((l: GLink) => {
          if (hlLinks.current.size > 0) return hlLinks.current.has(l) ? '#52525b' : MONO.edgeDim;
          if (hlNodes.current.size > 0) {
            const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
            const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
            return (hlNodes.current.has(s) && hlNodes.current.has(t)) ? '#52525b' : MONO.edgeDim;
          }
          return l.color;
        })
        .linkWidth((l: GLink) => hlLinks.current.has(l) ? 2 : l.width)
        .linkDirectionalParticles((l: GLink) => hlLinks.current.has(l) ? 3 : 0)
        .linkDirectionalParticleSpeed(0.005)
        .linkDirectionalParticleWidth(2)
        .linkDirectionalParticleColor(() => '#22d3ee')
        .onNodeHover((node: GNode | null) => {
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
          g.nodeColor(g.nodeColor());
          g.linkColor(g.linkColor());
          g.linkWidth(g.linkWidth());
          g.linkDirectionalParticles(g.linkDirectionalParticles());
        })
        .onNodeClick((n: GNode) => setInspectedFile(prev => prev === n._file ? null : n._file))
        .onNodeDragEnd((n: GNode) => { n.fx = n.x; n.fy = n.y; })
        .onBackgroundClick(() => setInspectedFile(null));

      // Labels + glow in a single canvas pass
      g.nodeCanvasObjectMode(() => 'after')
        .nodeCanvasObject((node: GNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
          const x = node.x ?? 0;
          const y = node.y ?? 0;
          const r = Math.sqrt(node.val) * 6;

          // Glow for active/conflict nodes
          if (node._prActive || node._conflictSev) {
            const glowColor = node._conflictSev ? (SEV_GLOW[node._conflictSev] ?? '#71717a') : ACTIVITY.prGlow;
            const gradient = ctx.createRadialGradient(x, y, r, x, y, r * 3);
            gradient.addColorStop(0, glowColor + '30');
            gradient.addColorStop(1, glowColor + '00');
            ctx.beginPath();
            ctx.arc(x, y, r * 3, 0, Math.PI * 2);
            ctx.fillStyle = gradient;
            ctx.fill();
          }

          // Labels — only when zoomed in or hovered
          if (globalScale < 3 && hlNodes.current.size === 0) return;
          if (globalScale < 3 && !hlNodes.current.has(node.id)) return;
          const dimmed = hlNodes.current.size > 0 && !hlNodes.current.has(node.id);
          if (dimmed) return;

          const fontSize = 11 / globalScale;
          ctx.font = `${fontSize}px JetBrains Mono, monospace`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';

          if (node._conflictSev) {
            ctx.fillStyle = SEV_CLR[node._conflictSev] ?? '#aaa';
            ctx.font = `bold ${fontSize}px JetBrains Mono, monospace`;
          } else if (node._prActive) {
            ctx.fillStyle = '#a5f3fc';
          } else {
            ctx.fillStyle = MONO.label;
          }
          ctx.fillText(node.name, x + r + 2, y);
        });

      // Cluster force
      if (g.d3Force) {
        // Custom cluster force — pushes nodes toward their directory centroid
        g.d3Force('cluster', (alpha: number) => {
          const str = 0.15 * alpha;
          for (const n of gNodes) {
            const parts = (n._file ?? '').split('/');
            const dir = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
            const center = dirMap.get(dir);
            if (!center || n.x == null || n.y == null) continue;
            (n as any).vx += (center.x - n.x) * str;
            (n as any).vy += (center.y - n.y) * str;
          }
        });

        const ch = g.d3Force('charge');
        if (ch) ch.strength(-(30 + repelForce * 3));
        const lk = g.d3Force('link');
        if (lk) lk.distance(60 + linkDist * 2.5);
      }

      graphRef.current = g;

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
  }, [codeData, overlay]);

  // Update forces on slider change
  useEffect(() => {
    const g = graphRef.current;
    if (!g?.d3Force) return;
    const ch = g.d3Force('charge'); if (ch) ch.strength(-(30 + repelForce * 3));
    const lk = g.d3Force('link'); if (lk) lk.distance(60 + linkDist * 2.5);
    if (g.d3ReheatSimulation) g.d3ReheatSimulation();
  }, [repelForce, linkDist]);

  // Stats
  const prFileCount = overlay?.pr_files ? new Set(overlay.pr_files.map(f => f.file_path)).size : 0;
  const conflictCount = overlay?.conflicts?.length ?? 0;
  const symbolCount = codeData?.nodes?.length ?? 0;

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0a0a0a]">
      <div ref={containerRef} className="absolute inset-0" />

      {!codeData && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0a0a0a]">
          <div className="flex flex-col items-center gap-3">
            <div className="size-6 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
            <span className="font-mono text-xs text-zinc-500">loading atlas</span>
          </div>
        </div>
      )}

      {/* Top bar */}
      <div className="absolute left-3 top-3 z-10 flex items-center gap-2">
        <button onClick={() => setShowSettings(s => !s)} className={cn('rounded border border-zinc-800 bg-zinc-950/90 px-2 py-1 font-mono text-[10px] backdrop-blur-sm', showSettings ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>settings</button>
        <span className="font-mono text-[10px] text-zinc-600">
          {symbolCount} symbols
          {prFileCount > 0 && <> · <span className="text-cyan-600">{prFileCount} files in PRs</span></>}
          {conflictCount > 0 && <> · <span className="text-red-600">{conflictCount} conflicts</span></>}
        </span>
      </div>

      {/* Legend */}
      <div className="absolute right-3 top-3 z-10 rounded-lg border border-zinc-800 bg-zinc-950/95 px-3 py-2.5 backdrop-blur-sm">
        <p className="mb-2 font-mono text-[9px] font-semibold uppercase tracking-widest text-zinc-600">Legend</p>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <span className="size-2.5 rounded-full bg-zinc-700" />
            <span className="font-mono text-[10px] text-zinc-500">Untouched</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="size-2.5 rounded-full bg-cyan-400" />
            <span className="font-mono text-[10px] text-cyan-400/80">Active PR</span>
          </div>
          {conflictCount > 0 && (
            <>
              <div className="flex items-center gap-2">
                <span className="size-2.5 rounded-full bg-red-500" />
                <span className="font-mono text-[10px] text-red-400/80">Critical conflict</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="size-2.5 rounded-full bg-orange-500" />
                <span className="font-mono text-[10px] text-orange-400/80">High conflict</span>
              </div>
            </>
          )}
        </div>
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

      {/* Bottom hint */}
      <div className="absolute bottom-3 left-3 z-10 rounded border border-zinc-800/50 bg-zinc-950/80 px-2 py-1.5 font-mono text-[10px] text-zinc-600 backdrop-blur-sm">
        hover: highlight · click: inspect · drag: pin
      </div>

      {/* File Inspector */}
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
              const target = nodes.find((n: GNode) => n._file === targetFile);
              if (target && g.centerAt && g.zoom) {
                g.centerAt(target.x ?? 0, target.y ?? 0, 600);
                g.zoom(3, 600);
              }
            }
          }}
        />
      )}
    </div>
  );
}
