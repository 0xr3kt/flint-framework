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
interface RecentFile {
  file_path: string; author: string; commits: number; last_touched: string;
}
interface AtlasOverlay {
  pr_files: PRFile[];
  conflicts: ConflictFile[];
  total_prs: number;
  recent_files: RecentFile[];
}

interface GNode {
  id: string; name: string; val: number; color: string;
  _kind: string; _file: string; _conn: number;
  _prActive: boolean; _conflictSev: string | null; _prAuthors: string[];
  _recentCommits: number; _recentAuthors: string[];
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
  recentNode: '#4ade80',  // green-400 — files with recent commits
  recentGlow: '#22c55e',  // green-500
  recentHot: '#facc15',   // yellow-400 — heavily committed files (5+)
  recentHotGlow: '#eab308', // yellow-500
};

const SEV_CLR: Record<string, string> = {
  critical: '#ef4444', high: '#f97316', medium: '#eab308', low: '#a1a1aa'
};
const SEV_GLOW: Record<string, string> = {
  critical: '#dc2626', high: '#ea580c', medium: '#ca8a04', low: '#71717a'
};

const TIME_RANGES = [
  { label: '1h', hours: 1 },
  { label: '4h', hours: 4 },
  { label: '12h', hours: 12 },
  { label: '24h', hours: 24 },
  { label: '3d', hours: 72 },
  { label: '7d', hours: 168 },
];

export default function AtlasGraph({ repo }: { repo: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<any>(null);
  const [codeData, setCodeData] = useState<CGData | null>(null);
  const [overlay, setOverlay] = useState<AtlasOverlay | null>(null);
  const [inspectedFile, setInspectedFile] = useState<string | null>(null);
  const [timeRange, setTimeRange] = useState(4); // default 4 hours
  const [showSettings, setShowSettings] = useState(false);
  const [repelForce, setRepelForce] = useState(50);
  const [linkDist, setLinkDist] = useState(50);

  // Search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<GNode[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const gNodesRef = useRef<GNode[]>([]);

  // Legend filter
  type FilterType = 'untouched' | 'recent' | 'hot' | 'pr' | 'conflict' | null;
  const [activeFilter, setActiveFilter] = useState<FilterType>(null);

  const hlNodes = useRef(new Set<string>());
  const hlLinks = useRef(new Set<GLink>());

  // Filter by legend type
  function applyFilter(filter: FilterType) {
    const next = activeFilter === filter ? null : filter;
    setActiveFilter(next);
    const g = graphRef.current;
    if (!g) return;
    hlNodes.current.clear();
    hlLinks.current.clear();
    if (next) {
      for (const n of gNodesRef.current) {
        const match =
          (next === 'untouched' && !n._prActive && !n._conflictSev && n._recentCommits === 0) ||
          (next === 'recent' && n._recentCommits > 0 && n._recentCommits < 5 && !n._prActive && !n._conflictSev) ||
          (next === 'hot' && n._recentCommits >= 5 && !n._prActive && !n._conflictSev) ||
          (next === 'pr' && n._prActive && !n._conflictSev) ||
          (next === 'conflict' && !!n._conflictSev);
        if (match) hlNodes.current.add(n.id);
      }
    }
    g.nodeColor(g.nodeColor());
    g.linkColor(g.linkColor());
  }

  // Search logic
  useEffect(() => {
    if (!searchQuery.trim()) { setSearchResults([]); return; }
    const q = searchQuery.toLowerCase();
    const results = gNodesRef.current.filter(n =>
      n.name.toLowerCase().includes(q) ||
      n._file.toLowerCase().includes(q) ||
      n._kind.toLowerCase().includes(q) ||
      n._prAuthors.some(a => a.toLowerCase().includes(q))
    ).slice(0, 20);
    setSearchResults(results);
  }, [searchQuery]);

  // Ctrl+F / Cmd+F
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchRef.current?.focus(), 50);
      }
      if (e.key === 'Escape') {
        setSearchOpen(false);
        setSearchQuery('');
        setSearchResults([]);
        hlNodes.current.clear();
        hlLinks.current.clear();
        graphRef.current?.nodeColor(graphRef.current.nodeColor());
        graphRef.current?.linkColor(graphRef.current.linkColor());
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function navigateToAtlasNode(node: GNode) {
    const g = graphRef.current;
    if (!g) return;
    hlNodes.current.clear();
    hlLinks.current.clear();
    hlNodes.current.add(node.id);
    // Highlight neighbors
    const { links } = g.graphData();
    for (const l of links) {
      const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
      const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
      if (s === node.id || t === node.id) {
        hlNodes.current.add(s);
        hlNodes.current.add(t);
      }
    }
    g.centerAt(node.x ?? 0, node.y ?? 0, 600);
    g.zoom(4, 600);
    g.nodeColor(g.nodeColor());
    g.linkColor(g.linkColor());
    setInspectedFile(node._file);
    setSearchOpen(false);
    setSearchQuery('');
  }

  // Highlight all search matches on the graph
  useEffect(() => {
    const g = graphRef.current;
    if (!g) return;
    if (searchResults.length > 0 && searchQuery.trim()) {
      hlNodes.current.clear();
      hlLinks.current.clear();
      for (const r of searchResults) hlNodes.current.add(r.id);
      g.nodeColor(g.nodeColor());
      g.linkColor(g.linkColor());
    }
  }, [searchResults]);

  // ── Fetch code graph (once) ──
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/code-graph?repo=${encodeURIComponent(repo)}`).then(r => r.json()).then((d: CGData) => { if (!cancelled) setCodeData(d); }).catch(() => {});
    return () => { cancelled = true; };
  }, [repo]);

  // ── Fetch overlay (re-fetches when time range changes) ──
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/atlas/overlay?repo=${encodeURIComponent(repo)}&hours=${timeRange}`)
      .then(r => r.json())
      .then((ov: AtlasOverlay) => { if (!cancelled) setOverlay(ov); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [repo, timeRange]);

  // ── Helper: compute overlay lookups from current overlay state ──
  function buildOverlayLookups(ov: AtlasOverlay | null) {
    const prFileSet = new Set<string>();
    const prFileAuthors = new Map<string, Set<string>>();
    const conflictFileMap = new Map<string, string>();
    const recentFileMap = new Map<string, { commits: number; authors: string[] }>();

    if (ov) {
      for (const pf of ov.pr_files) {
        prFileSet.add(pf.file_path);
        if (!prFileAuthors.has(pf.file_path)) prFileAuthors.set(pf.file_path, new Set());
        prFileAuthors.get(pf.file_path)!.add(pf.author_login);
      }
      const sevRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
      for (const cf of ov.conflicts) {
        const existing = conflictFileMap.get(cf.file_path);
        if (!existing || (sevRank[cf.severity] ?? 9) < (sevRank[existing] ?? 9)) {
          conflictFileMap.set(cf.file_path, cf.severity);
        }
      }
      for (const rf of ov.recent_files ?? []) {
        recentFileMap.set(rf.file_path, { commits: rf.commits, authors: rf.author.split(', ') });
      }
    }
    return { prFileSet, prFileAuthors, conflictFileMap, recentFileMap };
  }

  function colorNode(filePath: string, lookups: ReturnType<typeof buildOverlayLookups>): { color: string; inPR: boolean; conflictSev: string | null; recentCommits: number; recentAuthors: string[]; prAuthors: string[] } {
    const inPR = lookups.prFileSet.has(filePath);
    const conflictSev = lookups.conflictFileMap.get(filePath) ?? null;
    const recent = lookups.recentFileMap.get(filePath);
    const recentCommits = recent?.commits ?? 0;
    const recentAuthors = recent?.authors ?? [];
    const prAuthors = [...(lookups.prFileAuthors.get(filePath) ?? [])];

    let color = MONO.node;
    if (conflictSev) color = SEV_CLR[conflictSev] ?? MONO.node;
    else if (inPR) color = ACTIVITY.prNode;
    else if (recentCommits >= 5) color = ACTIVITY.recentHot;
    else if (recentCommits > 0) color = ACTIVITY.recentNode;

    return { color, inPR, conflictSev, recentCommits, recentAuthors, prAuthors };
  }

  // ── Build graph ONCE from codeData ──
  useEffect(() => {
    if (!codeData || !containerRef.current) return;
    const el = containerRef.current;
    let dead = false;

    const lookups = buildOverlayLookups(overlay);

    const symbolFileMap = new Map<number, string>();
    for (const s of codeData.nodes) symbolFileMap.set(s.id, s.filePath);

    const connCount = new Map<number, number>();
    for (const r of codeData.edges) {
      connCount.set(r.source, (connCount.get(r.source) ?? 0) + 1);
      connCount.set(r.target, (connCount.get(r.target) ?? 0) + 1);
    }

    const gNodes: GNode[] = codeData.nodes.map(s => {
      const conn = connCount.get(s.id) ?? 0;
      const c = colorNode(s.filePath, lookups);
      const sizeBoost = c.recentCommits > 0 ? Math.min(c.recentCommits, 5) : 0;
      return {
        id: String(s.id), name: s.name, val: 2 + conn / 2 + sizeBoost,
        color: c.color, _kind: s.kind, _file: s.filePath, _conn: conn,
        _prActive: c.inPR, _conflictSev: c.conflictSev, _prAuthors: c.prAuthors,
        _recentCommits: c.recentCommits, _recentAuthors: c.recentAuthors,
      };
    });
    gNodesRef.current = gNodes;

    const gLinks: GLink[] = codeData.edges
      .filter(r => r.type === 'calls' || r.type === 'imports')
      .map(r => {
        const srcFile = symbolFileMap.get(r.source);
        const tgtFile = symbolFileMap.get(r.target);
        const hasConflict = srcFile && tgtFile && (lookups.conflictFileMap.has(srcFile) || lookups.conflictFileMap.has(tgtFile));
        const bothInPR = srcFile && tgtFile && lookups.prFileSet.has(srcFile) && lookups.prFileSet.has(tgtFile);
        const bothRecent = srcFile && tgtFile && lookups.recentFileMap.has(srcFile) && lookups.recentFileMap.has(tgtFile);

        let color = MONO.edge;
        let width = 0.3;
        if (hasConflict) { color = SEV_CLR[lookups.conflictFileMap.get(srcFile!) ?? lookups.conflictFileMap.get(tgtFile!) ?? 'low'] + '40'; width = 0.8; }
        else if (bothInPR) { color = ACTIVITY.prEdge; width = 0.6; }
        else if (bothRecent) { color = '#16532440'; width = 0.5; }

        return { source: String(r.source), target: String(r.target), color, width, _type: r.type };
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
          const recentTag = n._recentCommits > 0 && !n._prActive
            ? `<span style="color:${n._recentCommits >= 5 ? '#facc15' : '#4ade80'};font-weight:bold">${n._recentCommits} COMMITS</span><br>`
            : '';
          const authors = n._prAuthors.length > 0
            ? `<span style="color:#06b6d4;font-size:10px">${n._prAuthors.map(a => '@' + a).join(', ')}</span><br>`
            : n._recentAuthors.length > 0
            ? `<span style="color:#4ade80;font-size:10px">${n._recentAuthors.join(', ')}</span><br>`
            : '';
          const borderColor = n._conflictSev ? SEV_CLR[n._conflictSev] : n._prActive ? '#164e63' : n._recentCommits >= 5 ? '#854d0e' : n._recentCommits > 0 ? '#14532d' : '#333';
          return `<div style="font-family:JetBrains Mono,monospace;font-size:12px;color:#d4d4d8;background:#18181b;padding:6px 10px;border-radius:6px;border:1px solid ${borderColor};line-height:1.6">
            ${prTag}${recentTag}<b>${n.name}</b> <span style="color:#52525b;font-size:10px">${n._kind}</span><br>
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

      // Labels + glow
      g.nodeCanvasObjectMode(() => 'after')
        .nodeCanvasObject((node: GNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
          const x = node.x ?? 0;
          const y = node.y ?? 0;
          const r = Math.sqrt(node.val) * 6;

          if (node._prActive || node._conflictSev || node._recentCommits > 0) {
            const glowColor = node._conflictSev ? (SEV_GLOW[node._conflictSev] ?? '#71717a') : node._prActive ? ACTIVITY.prGlow : node._recentCommits >= 5 ? ACTIVITY.recentHotGlow : ACTIVITY.recentGlow;
            const gradient = ctx.createRadialGradient(x, y, r, x, y, r * 3);
            gradient.addColorStop(0, glowColor + '30');
            gradient.addColorStop(1, glowColor + '00');
            ctx.beginPath();
            ctx.arc(x, y, r * 3, 0, Math.PI * 2);
            ctx.fillStyle = gradient;
            ctx.fill();
          }

          if (globalScale < 3 && hlNodes.current.size === 0) return;
          if (globalScale < 3 && !hlNodes.current.has(node.id)) return;
          if (hlNodes.current.size > 0 && !hlNodes.current.has(node.id)) return;

          const fontSize = 11 / globalScale;
          ctx.font = `${fontSize}px JetBrains Mono, monospace`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';

          if (node._conflictSev) { ctx.fillStyle = SEV_CLR[node._conflictSev] ?? '#aaa'; ctx.font = `bold ${fontSize}px JetBrains Mono, monospace`; }
          else if (node._prActive) ctx.fillStyle = '#a5f3fc';
          else if (node._recentCommits >= 5) ctx.fillStyle = '#fde68a';
          else if (node._recentCommits > 0) ctx.fillStyle = '#bbf7d0';
          else ctx.fillStyle = MONO.label;
          ctx.fillText(node.name, x + r + 2, y);
        });

      if (g.d3Force) {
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
  }, [codeData]); // only rebuild graph when codeData changes, NOT overlay

  // ── Update colors in-place when overlay changes (no graph rebuild) ──
  useEffect(() => {
    const g = graphRef.current;
    if (!g || !overlay) return;

    const lookups = buildOverlayLookups(overlay);
    const { nodes } = g.graphData();

    for (const node of nodes as GNode[]) {
      const c = colorNode(node._file, lookups);
      node.color = c.color;
      node._prActive = c.inPR;
      node._conflictSev = c.conflictSev;
      node._recentCommits = c.recentCommits;
      node._recentAuthors = c.recentAuthors;
      node._prAuthors = c.prAuthors;
      const sizeBoost = c.recentCommits > 0 ? Math.min(c.recentCommits, 5) : 0;
      node.val = 2 + node._conn / 2 + sizeBoost;
    }

    gNodesRef.current = nodes as GNode[];
    hlNodes.current.clear();
    hlLinks.current.clear();
    setActiveFilter(null);

    // Trigger re-render without restarting simulation
    g.nodeColor(g.nodeColor());
    g.nodeVal(g.nodeVal());
    g.linkColor(g.linkColor());
  }, [overlay]);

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
  const recentFileCount = overlay?.recent_files?.length ?? 0;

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
        <button onClick={() => { setSearchOpen(s => !s); setTimeout(() => searchRef.current?.focus(), 50); }} className={cn('rounded border border-zinc-800 bg-zinc-950/90 px-2 py-1 font-mono text-[10px] backdrop-blur-sm', searchOpen ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>
          search <span className="text-zinc-700 ml-1">⌘F</span>
        </button>
        <span className="font-mono text-[10px] text-zinc-600">
          {symbolCount} symbols
          {recentFileCount > 0 && <> · <span className="text-green-500">{recentFileCount} active files</span></>}
          {prFileCount > 0 && <> · <span className="text-cyan-600">{prFileCount} in PRs</span></>}
          {conflictCount > 0 && <> · <span className="text-red-600">{conflictCount} conflicts</span></>}
        </span>
      </div>

      {/* Search panel */}
      {searchOpen && (
        <div className="absolute left-3 top-12 z-30 w-80 rounded-lg border border-zinc-800 bg-zinc-950/95 backdrop-blur-sm overflow-hidden">
          <div className="flex items-center gap-2 border-b border-zinc-800/50 px-3 py-2">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#71717a" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input
              ref={searchRef}
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && searchResults.length > 0) navigateToAtlasNode(searchResults[0]!); if (e.key === 'Escape') { setSearchOpen(false); setSearchQuery(''); } }}
              placeholder="Search symbols, files, @authors..."
              className="flex-1 bg-transparent font-mono text-xs text-zinc-200 placeholder-zinc-600 outline-none"
              autoFocus
            />
            {searchResults.length > 0 && <span className="font-mono text-[10px] text-zinc-500">{searchResults.length} found</span>}
          </div>
          {searchResults.length > 0 && (
            <div className="max-h-72 overflow-y-auto">
              {searchResults.map(node => (
                <button
                  key={node.id}
                  onClick={() => navigateToAtlasNode(node)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800/40 transition-colors"
                >
                  <span className={cn('flex-shrink-0 size-2 rounded-full', node._conflictSev ? 'bg-red-500' : node._prActive ? 'bg-cyan-400' : node._recentCommits >= 5 ? 'bg-yellow-400' : node._recentCommits > 0 ? 'bg-green-400' : 'bg-zinc-700')} />
                  <span className="font-mono text-xs text-zinc-200 truncate">{node.name}</span>
                  <span className="font-mono text-[9px] text-zinc-600">{node._kind}</span>
                  <span className="ml-auto font-mono text-[10px] text-zinc-600 truncate max-w-[120px]">{shortName(node._file)}</span>
                </button>
              ))}
            </div>
          )}
          {searchQuery && searchResults.length === 0 && (
            <div className="px-3 py-3 text-center font-mono text-[10px] text-zinc-600">No matches</div>
          )}
        </div>
      )}

      {/* Legend / Filters */}
      <div className="absolute right-3 top-3 z-10 rounded-lg border border-zinc-800 bg-zinc-950/95 px-3 py-2.5 backdrop-blur-sm">
        <p className="mb-2 font-mono text-[9px] font-semibold uppercase tracking-widest text-zinc-600">Filter</p>
        <div className="flex flex-col gap-1">
          {([
            { id: 'untouched' as FilterType, dot: 'bg-zinc-700', text: 'text-zinc-500', label: 'Untouched' },
            { id: 'recent' as FilterType, dot: 'bg-green-400', text: 'text-green-400/80', label: 'Recent commits' },
            { id: 'hot' as FilterType, dot: 'bg-yellow-400', text: 'text-yellow-400/80', label: 'Hot (5+ commits)' },
            { id: 'pr' as FilterType, dot: 'bg-cyan-400', text: 'text-cyan-400/80', label: 'Active PR' },
            ...(conflictCount > 0 ? [{ id: 'conflict' as FilterType, dot: 'bg-red-500', text: 'text-red-400/80', label: 'Conflicts' }] : []),
          ]).map(item => (
            <button
              key={item.id}
              onClick={() => applyFilter(item.id)}
              className={cn(
                'flex items-center gap-2 rounded px-1.5 py-1 text-left transition-colors',
                activeFilter === item.id ? 'bg-zinc-800' : 'hover:bg-zinc-800/40'
              )}
            >
              <span className={cn('size-2.5 rounded-full', item.dot, activeFilter && activeFilter !== item.id && 'opacity-30')} />
              <span className={cn('font-mono text-[10px]', item.text, activeFilter && activeFilter !== item.id && 'opacity-30')}>
                {item.label}
              </span>
            </button>
          ))}
          {activeFilter && (
            <button
              onClick={() => applyFilter(null)}
              className="mt-1 rounded border border-zinc-800 px-1.5 py-0.5 font-mono text-[9px] text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300 transition-colors"
            >
              Clear filter
            </button>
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

      {/* Time range selector */}
      <div className="absolute right-3 bottom-3 z-10 rounded-lg border border-zinc-800 bg-zinc-950/95 px-2 py-2 backdrop-blur-sm">
        <p className="mb-1.5 font-mono text-[9px] font-semibold uppercase tracking-widest text-zinc-600">Time range</p>
        <div className="flex gap-1">
          {TIME_RANGES.map(t => (
            <button
              key={t.hours}
              onClick={() => setTimeRange(t.hours)}
              className={cn(
                'rounded px-2 py-1 font-mono text-[10px] transition-colors',
                timeRange === t.hours
                  ? 'bg-zinc-700 text-zinc-100'
                  : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300'
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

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
