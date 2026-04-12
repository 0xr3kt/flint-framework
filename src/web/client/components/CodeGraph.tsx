import React, { useRef, useEffect, useState } from 'react';
import { cn } from '@/lib/utils';

interface CGNode {
  id: string; name: string; kind: string; filePath: string; dir: string;
  startLine: number; endLine: number; isExported: boolean;
  paramCount: number; returnType: string | null; isAsync: boolean;
  callerCount: number; calleeCount: number; parentId: string | null;
}
interface CGEdge { source: string; target: string; confidence: number; tier: number; type: string; }
interface CGData { nodes: CGNode[]; edges: CGEdge[]; meta: { totalSymbols: number; totalEdges: number }; }

interface GNode extends CGNode {
  val: number; color: string; _dirIdx: number;
  x?: number; y?: number; fx?: number; fy?: number;
}
interface GLink { source: string | GNode; target: string | GNode; color: string; width: number; }

function shortPath(fp: string) { const p = fp.split('/'); return p.length > 2 ? p.slice(-2).join('/') : fp; }

interface FileTreeEntry { file_path: string; symbol_count: number; }
interface FileViewerData { filePath: string; content: string; symbols: Array<{ name: string; kind: string; start_line: number; end_line: number }>; }

function buildTree(files: FileTreeEntry[]): Map<string, { files: FileTreeEntry[]; dirs: string[] }> {
  const tree = new Map<string, { files: FileTreeEntry[]; dirs: string[] }>();
  for (const f of files) {
    const parts = f.file_path.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const dir = parts.slice(0, i + 1).join('/');
      if (!tree.has(dir)) tree.set(dir, { files: [], dirs: [] });
      const child = parts.slice(0, i + 2).join('/');
      if (i + 2 === parts.length) {
        tree.get(dir)!.files.push(f);
      } else {
        const dirs = tree.get(dir)!.dirs;
        if (!dirs.includes(child)) dirs.push(child);
      }
    }
    // Root level files
    if (parts.length === 1) {
      if (!tree.has('')) tree.set('', { files: [], dirs: [] });
      tree.get('')!.files.push(f);
    }
  }
  return tree;
}

const KIND_ICON: Record<string, string> = { function: 'fn', method: 'mt', class: 'cl', interface: 'if', variable: 'vr', type_alias: 'ty' };

export default function CodeGraph({ repo }: { repo: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<any>(null);
  const [data, setData] = useState<CGData | null>(null);
  const [selected, setSelected] = useState<CGNode | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [repelForce, setRepelForce] = useState(50);
  const [linkDist, setLinkDist] = useState(50);
  const hlNodes = useRef(new Set<string>());
  const hlLinks = useRef(new Set<GLink>());

  // Search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CGNode[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  // File tree
  const [fileTree, setFileTree] = useState<FileTreeEntry[]>([]);
  const [treeOpen, setTreeOpen] = useState(true);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  // File viewer (right card)
  const [viewingFile, setViewingFile] = useState<FileViewerData | null>(null);

  // Search logic
  useEffect(() => {
    if (!searchQuery.trim() || !data) { setSearchResults([]); return; }
    const q = searchQuery.toLowerCase();
    const results = data.nodes.filter(n =>
      n.name.toLowerCase().includes(q) ||
      n.filePath.toLowerCase().includes(q) ||
      n.kind.toLowerCase().includes(q)
    ).slice(0, 20);
    setSearchResults(results);
  }, [searchQuery, data]);

  // Ctrl+F / Cmd+F to open search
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
        // Clear search highlights
        hlNodes.current.clear();
        hlLinks.current.clear();
        graphRef.current?.nodeColor(graphRef.current.nodeColor());
        graphRef.current?.linkColor(graphRef.current.linkColor());
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function navigateToNode(node: CGNode) {
    const g = graphRef.current;
    if (!g) return;
    const { nodes } = g.graphData();
    const gNode = nodes.find((n: GNode) => n.id === node.id);
    if (gNode) {
      // Highlight this node and its neighbors
      hlNodes.current.clear();
      hlLinks.current.clear();
      hlNodes.current.add(gNode.id);
      const { links } = g.graphData();
      for (const l of links) {
        const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
        const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
        if (s === gNode.id || t === gNode.id) {
          hlNodes.current.add(s);
          hlNodes.current.add(t);
        }
      }
      g.centerAt(gNode.x ?? 0, gNode.y ?? 0, 600);
      g.zoom(4, 600);
      g.nodeColor(g.nodeColor());
      g.linkColor(g.linkColor());
    }
    setSelected(node);
    setViewingFile(null);
    setSearchOpen(false);
    setSearchQuery('');
  }

  function highlightAllMatches() {
    const g = graphRef.current;
    if (!g || searchResults.length === 0) return;
    hlNodes.current.clear();
    hlLinks.current.clear();
    for (const r of searchResults) hlNodes.current.add(r.id);
    g.nodeColor(g.nodeColor());
    g.linkColor(g.linkColor());
  }

  useEffect(() => {
    if (searchResults.length > 0 && searchQuery.trim()) highlightAllMatches();
  }, [searchResults]);

  useEffect(() => {
    let c = false;
    fetch(`/api/code-graph?repo=${encodeURIComponent(repo)}`).then(r => r.json()).then((d: CGData) => { if (!c) setData(d); }).catch(() => {});
    return () => { c = true; };
  }, [repo]);

  // Fetch file tree
  useEffect(() => {
    fetch(`/api/code-graph/files?repo=${encodeURIComponent(repo)}`).then(r => r.json()).then(d => setFileTree(d.files ?? [])).catch(() => {});
  }, [repo]);

  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    fetch(`/api/code-graph/symbol?repo=${encodeURIComponent(repo)}&id=${encodeURIComponent(selected.id)}`).then(r => r.json()).then(d => setDetail(d)).catch(() => setDetail(null));
  }, [selected, repo]);

  // Open file in viewer
  function openFile(filePath: string) {
    fetch(`/api/code-graph/file-content?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(filePath)}`).then(r => r.json()).then(d => {
      setViewingFile(d);
      setSelected(null);
      // Navigate graph to the file node + highlight all symbols in that file
      const g = graphRef.current;
      if (g) {
        const { nodes, links } = g.graphData();
        // Find the file node OR any symbol node from that file
        const fileNode = nodes.find((n: GNode) => n.id === filePath);
        const fileSymbols = nodes.filter((n: GNode) => n.filePath === filePath);
        const targetNode = fileNode ?? fileSymbols[0];

        if (targetNode) {
          g.centerAt(targetNode.x ?? 0, targetNode.y ?? 0, 600);
          g.zoom(3, 600);
        }

        // Highlight all symbols from this file
        hlNodes.current.clear();
        hlLinks.current.clear();
        for (const sym of fileSymbols) hlNodes.current.add(sym.id);
        if (fileNode) hlNodes.current.add(fileNode.id);
        g.nodeColor(g.nodeColor());
        g.linkColor(g.linkColor());
      }
    }).catch(() => {});
  }

  useEffect(() => {
    if (!data || !containerRef.current) return;
    const el = containerRef.current;
    let dead = false;

    const dirs = [...new Set(data.nodes.map(n => n.dir))].sort();
    const dirIdx = new Map(dirs.map((d, i) => [d, i]));
    const maxConn = Math.max(...data.nodes.map(n => n.callerCount + n.calleeCount), 1);

    const COLORS = [
      '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4',
      '#3b82f6', '#8b5cf6', '#d946ef', '#ec4899', '#f43f5e',
      '#14b8a6', '#84cc16', '#f59e0b', '#6366f1', '#0ea5e9',
      '#a855f7', '#10b981', '#fb923c', '#e879f9', '#2dd4bf',
    ];

    const gNodes: GNode[] = data.nodes.map(n => {
      const conn = n.callerCount + n.calleeCount;
      const di = dirIdx.get(n.dir) ?? 0;
      // Size from connections — log scale so hubs are big but not insane
      const val = 2 + conn / 2;
      return {
        ...n,
        val,
        color: COLORS[di % COLORS.length]!,
        _dirIdx: di,
      };
    });

    const nodeColorMap = new Map(gNodes.map(n => [n.id, n.color]));
    const gLinks: GLink[] = data.edges.filter(e => e.type === 'calls' || e.type === 'imports').map(e => ({
      source: e.source, target: e.target,
      color: (nodeColorMap.get(e.source) ?? '#3f3f46') + '30',
      width: 0.5,
    }));

    async function create() {
      const lib: any = (await import('force-graph')).default;
      if (dead) return;
      el.innerHTML = '';

      const g = lib()(el)
        .graphData({ nodes: gNodes, links: gLinks })
        .backgroundColor('#0a0a0e')
        .width(el.clientWidth).height(el.clientHeight)
        .nodeRelSize(6)
        .nodeVal((n: GNode) => n.val)
        .nodeColor((n: GNode) => {
          if (hlNodes.current.size === 0) return n.color;
          return hlNodes.current.has(n.id) ? n.color : '#111115';
        })
        .nodeLabel((n: GNode) => {
          return `<div style="font-family:JetBrains Mono,monospace;font-size:13px;color:#e4e4e7;background:#111118;padding:8px 12px;border-radius:8px;border:1px solid #333;line-height:1.6;max-width:400px">
            <b>${n.name}</b> <span style="color:#71717a;font-size:10px">${n.kind}</span><br>
            <span style="color:#52525b;font-size:11px">${n.filePath}:${n.startLine}</span><br>
            <span style="color:#94a3b8;font-size:11px">${n.callerCount} callers · ${n.calleeCount} calls</span>
          </div>`;
        })
        .linkColor((l: GLink) => {
          if (hlLinks.current.size > 0) return hlLinks.current.has(l) ? '#d4d4d880' : '#00000000';
          if (hlNodes.current.size > 0) {
            const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
            const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
            return (hlNodes.current.has(s) && hlNodes.current.has(t)) ? '#d4d4d850' : '#00000000';
          }
          return l.color;
        })
        .linkWidth((l: GLink) => hlLinks.current.has(l) ? 1.5 : l.width)
        .linkDirectionalParticles((l: GLink) => hlLinks.current.has(l) ? 3 : 0)
        .linkDirectionalParticleSpeed(0.008)
        .linkDirectionalParticleWidth(1.5)
        .linkDirectionalParticleColor(() => '#ffffff')
        .onNodeHover((node: GNode | null) => {
          hlNodes.current.clear(); hlLinks.current.clear();
          if (node) {
            hlNodes.current.add(node.id);
            gLinks.forEach(l => {
              const s = typeof l.source === 'string' ? l.source : (l.source as GNode).id;
              const t = typeof l.target === 'string' ? l.target : (l.target as GNode).id;
              if (s === node.id || t === node.id) { hlNodes.current.add(s); hlNodes.current.add(t); hlLinks.current.add(l); }
            });
          }
          el.style.cursor = node ? 'pointer' : 'default';
          g.nodeColor(g.nodeColor()); g.linkColor(g.linkColor());
          g.linkWidth(g.linkWidth()); g.linkDirectionalParticles(g.linkDirectionalParticles());
        })
        .onNodeClick((n: GNode) => {
          setSelected(prev => prev?.id === n.id ? null : n);
          setViewingFile(null);
          // Auto-expand file tree to this file's location
          if (n.filePath) {
            const parts = n.filePath.split('/');
            const newExpanded = new Set(expandedDirs);
            for (let i = 1; i < parts.length; i++) {
              newExpanded.add(parts.slice(0, i).join('/'));
            }
            setExpandedDirs(newExpanded);
          }
        })
        .onNodeDragEnd((n: GNode) => { n.fx = n.x; n.fy = n.y; })
        .onBackgroundClick(() => setSelected(null));

      // Labels — only on hover/zoom
      g.nodeCanvasObjectMode(() => 'after')
        .nodeCanvasObject((node: GNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
          const isHl = hlNodes.current.has(node.id);
          if (!isHl && globalScale < 2) return;
          if (!isHl && globalScale < 4 && node.val < 3) return;
          const dimmed = hlNodes.current.size > 0 && !isHl;
          if (dimmed) return;
          const fontSize = Math.min(12, 10 / globalScale);
          ctx.font = `${fontSize}px JetBrains Mono, monospace`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#d4d4d8';
          const r = Math.sqrt(node.val) * 3 + 2;
          ctx.fillText(node.name, (node.x ?? 0) + r, node.y ?? 0);
        });

      // Forces with clustering
      if (g.d3Force) {
        g.d3Force('charge')?.strength(-(60 + repelForce * 3));
        g.d3Force('link')?.distance(40 + linkDist);
        g.d3Force('center')?.strength(0.05);

        const clusterCenters = new Map<number, { x: number; y: number }>();
        const goldenAngle = Math.PI * (3 - Math.sqrt(5));
        const spread = Math.sqrt(gNodes.length) * 10;
        dirs.forEach((_, i) => {
          const angle = i * goldenAngle;
          const radius = spread * Math.sqrt((i + 1) / dirs.length);
          clusterCenters.set(i, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
        });
        g.d3Force('cluster', (alpha: number) => {
          const str = 0.35 * alpha;
          for (const node of gNodes) {
            const c = clusterCenters.get(node._dirIdx);
            if (!c || node.x == null || node.y == null) continue;
            node.x += (c.x - node.x) * str;
            node.y += (c.y - node.y) * str;
          }
        });
      }

      graphRef.current = g;
      const ro = new ResizeObserver(() => { if (!dead) g.width(el.clientWidth).height(el.clientHeight); });
      ro.observe(el);
      return () => ro.disconnect();
    }

    let roCleanup: (() => void) | undefined;
    create().then(c => { roCleanup = c ?? undefined; });
    return () => { dead = true; roCleanup?.(); graphRef.current = null; el.innerHTML = ''; };
  }, [data]);

  useEffect(() => {
    const g = graphRef.current;
    if (!g?.d3Force) return;
    g.d3Force('charge')?.strength(-(60 + repelForce * 3));
    g.d3Force('link')?.distance(40 + linkDist);
    if (g.d3ReheatSimulation) g.d3ReheatSimulation();
  }, [repelForce, linkDist]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0a0a0e]">
      <div ref={containerRef} className="absolute inset-0" />

      {!data && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0a0a0e]">
          <div className="flex flex-col items-center gap-3">
            <div className="size-6 animate-spin rounded-full border-2 border-zinc-500 border-t-transparent" />
            <span className="font-mono text-xs text-zinc-600">loading code graph</span>
          </div>
        </div>
      )}

      {/* Top bar */}
      <div className="absolute left-3 top-3 z-10 flex items-center gap-2">
        <button onClick={() => setShowSettings(s => !s)} className={cn('rounded border border-zinc-800 bg-zinc-950/90 px-2 py-1 font-mono text-[10px] backdrop-blur-sm', showSettings ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>settings</button>
        <button onClick={() => { setSearchOpen(s => !s); setTimeout(() => searchRef.current?.focus(), 50); }} className={cn('rounded border border-zinc-800 bg-zinc-950/90 px-2 py-1 font-mono text-[10px] backdrop-blur-sm', searchOpen ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300')}>
          search <span className="text-zinc-700 ml-1">⌘F</span>
        </button>
        {data && <span className="font-mono text-[10px] text-zinc-600">{data.meta.totalSymbols} symbols · {data.meta.totalEdges} edges</span>}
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
              onKeyDown={e => { if (e.key === 'Enter' && searchResults.length > 0) navigateToNode(searchResults[0]!); if (e.key === 'Escape') { setSearchOpen(false); setSearchQuery(''); } }}
              placeholder="Search symbols, files..."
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
                  onClick={() => navigateToNode(node)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800/40 transition-colors"
                >
                  <span className="flex-shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-500">{KIND_ICON[node.kind] ?? node.kind}</span>
                  <span className="font-mono text-xs text-zinc-200 truncate">{node.name}</span>
                  <span className="ml-auto font-mono text-[10px] text-zinc-600 truncate max-w-[140px]">{shortPath(node.filePath)}</span>
                </button>
              ))}
            </div>
          )}
          {searchQuery && searchResults.length === 0 && (
            <div className="px-3 py-3 text-center font-mono text-[10px] text-zinc-600">No matches</div>
          )}
        </div>
      )}

      {showSettings && (
        <div className="absolute left-3 top-12 z-20 w-52 rounded-lg border border-zinc-800 bg-zinc-950/95 px-3 py-3 backdrop-blur-sm">
          <p className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-zinc-500">Forces</p>
          {[{ label: 'Spread', value: repelForce, set: setRepelForce }, { label: 'Distance', value: linkDist, set: setLinkDist }].map(({ label, value, set }) => (
            <div key={label} className="mb-2">
              <div className="flex justify-between"><span className="font-mono text-[10px] text-zinc-400">{label}</span><span className="font-mono text-[9px] text-zinc-600">{value}</span></div>
              <input type="range" min={0} max={100} value={value} onChange={e => set(parseInt(e.target.value))} className="mt-1 h-1 w-full cursor-pointer appearance-none rounded-full bg-zinc-800 accent-zinc-400 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-zinc-300" />
            </div>
          ))}
        </div>
      )}

      <div className="absolute bottom-3 right-3 z-10 rounded border border-zinc-800/50 bg-zinc-950/80 px-2 py-1.5 font-mono text-[10px] text-zinc-600 backdrop-blur-sm">
        hover: highlight · click: inspect · drag: pin
      </div>

      {/* ── FILE TREE SIDEBAR (left) ── */}
      {treeOpen && fileTree.length > 0 && (
        <div className="absolute left-0 top-0 bottom-0 z-20 w-[260px] flex flex-col border-r border-zinc-800/40 bg-[#0a0a10]/95 backdrop-blur-lg">
          <div className="flex items-center justify-between border-b border-zinc-800/30 px-3 py-2">
            <span className="font-mono text-[11px] font-bold uppercase tracking-[0.15em] text-zinc-500">Files</span>
            <button onClick={() => setTreeOpen(false)} className="rounded p-1 text-zinc-600 hover:bg-zinc-800 hover:text-zinc-300">
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M8 1L2 5l6 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
            </button>
          </div>
          <div className="flex-1 overflow-y-auto py-1">
            <FileTreeView
              files={fileTree}
              expanded={expandedDirs}
              onToggle={(dir) => setExpandedDirs(prev => { const n = new Set(prev); n.has(dir) ? n.delete(dir) : n.add(dir); return n; })}
              onFileClick={openFile}
              activeFile={viewingFile?.filePath ?? selected?.filePath ?? null}
            />
          </div>
        </div>
      )}

      {/* Tree toggle button when closed */}
      {!treeOpen && (
        <button onClick={() => setTreeOpen(true)} className="absolute left-2 top-14 z-20 rounded border border-zinc-800 bg-zinc-950/90 p-1.5 text-zinc-500 hover:text-zinc-300 backdrop-blur-sm">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M4 1l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      )}

      {/* ── FILE VIEWER CARD (right) ── */}
      {viewingFile && (
        <div className="absolute right-4 top-4 bottom-4 z-30 w-[520px] flex flex-col overflow-hidden rounded-2xl border border-zinc-800/40 bg-[#0a0a10]/95 backdrop-blur-lg">
          <div className="flex-shrink-0 border-b border-zinc-800/30 px-5 py-3">
            <div className="flex items-center justify-between">
              <div>
                <span className="font-mono text-sm font-semibold text-zinc-100">{viewingFile.filePath.split('/').pop()}</span>
                <p className="mt-0.5 font-mono text-xs text-zinc-600">{viewingFile.filePath}</p>
              </div>
              <button onClick={() => setViewingFile(null)} className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
              </button>
            </div>
            {viewingFile.symbols.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {viewingFile.symbols.slice(0, 12).map((s, i) => (
                  <span key={i} className="rounded bg-zinc-800/50 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
                    <span className="text-zinc-600">{KIND_ICON[s.kind] ?? s.kind}</span> {s.name}
                  </span>
                ))}
                {viewingFile.symbols.length > 12 && <span className="px-1 py-0.5 font-mono text-[9px] text-zinc-600">+{viewingFile.symbols.length - 12}</span>}
              </div>
            )}
          </div>
          <div className="flex-1 overflow-y-auto">
            {viewingFile.content.split('\n').map((line, i) => {
              const lineNum = i + 1;
              const sym = viewingFile.symbols.find(s => lineNum >= s.start_line && lineNum <= s.end_line);
              const isSymStart = viewingFile.symbols.some(s => s.start_line === lineNum);
              return (
                <div key={i} className="flex" style={{
                  borderLeft: sym ? '3px solid #06b6d4' : '3px solid transparent',
                  background: sym ? 'rgba(6, 182, 212, 0.04)' : 'transparent',
                }}>
                  <span className={cn('flex-shrink-0 w-12 text-right pr-3 select-none font-mono text-[11px] leading-[1.6]', sym ? 'text-cyan-700' : 'text-zinc-700')}>{lineNum}</span>
                  <pre className={cn('flex-1 font-mono text-[13px] leading-[1.6] whitespace-pre overflow-x-auto', sym ? 'text-zinc-200' : 'text-zinc-400')}><code>{line}</code></pre>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Detail panel — RIGHT SIDE */}
      {selected && detail && !viewingFile && (
        <div className="absolute right-4 top-4 bottom-4 z-30 w-[520px] flex flex-col overflow-hidden rounded-2xl border border-zinc-800/40 bg-[#0a0a10]/95 backdrop-blur-lg">
          <div className="flex-shrink-0 border-b border-zinc-800/30 px-5 py-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-400">{selected.kind}</span>
                <span className="font-mono text-sm font-semibold text-zinc-100">{selected.name}</span>
              </div>
              <button onClick={() => setSelected(null)} className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
              </button>
            </div>
            <p className="mt-1 font-mono text-xs text-zinc-600">{selected.filePath} · L{selected.startLine}–L{selected.endLine}</p>
          </div>

          {detail.symbol?.content && (
            <div className="flex-shrink-0 max-h-[45%] overflow-auto border-b border-zinc-800/20">
              {detail.symbol.content.split('\n').map((line: string, i: number) => {
                const lineNum = (detail.symbol.contextStartLine ?? selected.startLine ?? 1) + i;
                const isHighlighted = lineNum >= selected.startLine && lineNum <= selected.endLine;
                return (
                  <div key={i} className="flex" style={{
                    borderLeft: isHighlighted ? '3px solid #06b6d4' : '3px solid transparent',
                    background: isHighlighted ? 'rgba(6, 182, 212, 0.06)' : 'transparent',
                  }}>
                    <span className={cn('flex-shrink-0 w-12 text-right pr-3 select-none font-mono text-[11px] leading-[1.6]', isHighlighted ? 'text-cyan-600' : 'text-zinc-700')}>{lineNum}</span>
                    <pre className={cn('flex-1 font-mono text-[13px] leading-[1.6] whitespace-pre overflow-x-auto', isHighlighted ? 'text-zinc-200' : 'text-zinc-500')}><code>{line}</code></pre>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {detail.callers?.length > 0 && (
              <div>
                <p className="mb-2 font-mono text-[11px] font-bold uppercase tracking-[0.15em] text-zinc-500">Called By <span className="text-zinc-400">{detail.callerCount}</span></p>
                <div className="space-y-1">
                  {detail.callers.map((c: any) => (
                    <button key={c.id} onClick={() => {
                      const found = data?.nodes.find(n => n.id === c.id);
                      if (found) { setSelected(found); graphRef.current?.centerAt?.((found as any).x ?? 0, (found as any).y ?? 0, 600); graphRef.current?.zoom?.(3, 600); }
                    }} className="flex w-full items-center gap-2 rounded-lg bg-zinc-800/20 px-3 py-2 text-left hover:bg-zinc-800/40 transition-colors group">
                      <span className="font-mono text-sm text-zinc-300 group-hover:text-white">{c.name}</span>
                      <span className="ml-auto font-mono text-[10px] text-zinc-700">{shortPath(c.filePath)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {detail.callees?.length > 0 && (
              <div>
                <p className="mb-2 font-mono text-[11px] font-bold uppercase tracking-[0.15em] text-zinc-500">Calls <span className="text-zinc-400">{detail.calleeCount}</span></p>
                <div className="space-y-1">
                  {detail.callees.map((c: any) => (
                    <button key={c.id} onClick={() => {
                      const found = data?.nodes.find(n => n.id === c.id);
                      if (found) { setSelected(found); graphRef.current?.centerAt?.((found as any).x ?? 0, (found as any).y ?? 0, 600); graphRef.current?.zoom?.(3, 600); }
                    }} className="flex w-full items-center gap-2 rounded-lg bg-zinc-800/20 px-3 py-2 text-left hover:bg-zinc-800/40 transition-colors group">
                      <span className="font-mono text-sm text-zinc-300 group-hover:text-white">{c.name}</span>
                      <span className="ml-auto font-mono text-[10px] text-zinc-700">{shortPath(c.filePath)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── File Tree Component ────────────────────────────────────────────────────

function FileTreeView({ files, expanded, onToggle, onFileClick, activeFile }: {
  files: FileTreeEntry[];
  expanded: Set<string>;
  onToggle: (dir: string) => void;
  onFileClick: (path: string) => void;
  activeFile: string | null;
}) {
  // Build nested structure
  const roots = new Map<string, string[]>();
  const filesByDir = new Map<string, FileTreeEntry[]>();

  for (const f of files) {
    const parts = f.file_path.split('/');
    const topDir = parts[0]!;
    if (!roots.has(topDir)) roots.set(topDir, []);
    if (parts.length === 1) {
      if (!filesByDir.has('')) filesByDir.set('', []);
      filesByDir.get('')!.push(f);
    }
  }

  // Group files by their directory
  for (const f of files) {
    const dir = f.file_path.split('/').slice(0, -1).join('/');
    if (!filesByDir.has(dir)) filesByDir.set(dir, []);
    filesByDir.get(dir)!.push(f);
  }

  // Get all unique directories
  const allDirs = [...new Set(files.map(f => {
    const parts = f.file_path.split('/');
    const dirs: string[] = [];
    for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join('/'));
    return dirs;
  }).flat())].sort();

  // Top-level dirs
  const topDirs = [...new Set(files.map(f => f.file_path.split('/')[0]!))].sort();

  function renderDir(dirPath: string, depth: number): React.ReactNode {
    const isOpen = expanded.has(dirPath);
    const dirName = dirPath.split('/').pop()!;
    const childDirs = allDirs.filter(d => {
      const parent = d.split('/').slice(0, -1).join('/');
      return parent === dirPath;
    });
    const childFiles = filesByDir.get(dirPath) ?? [];

    return (
      <div key={dirPath}>
        <button onClick={() => onToggle(dirPath)}
          className="flex w-full items-center gap-1.5 px-2 py-1 text-left hover:bg-zinc-800/30 transition-colors"
          style={{ paddingLeft: `${depth * 12 + 8}px` }}>
          <svg width="8" height="8" viewBox="0 0 8 8" fill="none" className={cn('transition-transform', isOpen && 'rotate-90')}>
            <path d="M2 1l4 3-4 3" stroke="#71717a" strokeWidth="1.2" />
          </svg>
          <span className="font-mono text-[11px] text-amber-500/80">📁</span>
          <span className="font-mono text-[11px] text-zinc-300">{dirName}</span>
          <span className="ml-auto font-mono text-[9px] text-zinc-700">{childFiles.length}</span>
        </button>
        {isOpen && (
          <>
            {childDirs.map(d => renderDir(d, depth + 1))}
            {childFiles.map(f => (
              <button key={f.file_path} onClick={() => onFileClick(f.file_path)}
                className={cn('flex w-full items-center gap-1.5 py-1 text-left hover:bg-zinc-800/30 transition-colors',
                  activeFile === f.file_path && 'bg-cyan-900/20')}
                style={{ paddingLeft: `${(depth + 1) * 12 + 8}px` }}>
                <span className="font-mono text-[10px] text-zinc-600">📄</span>
                <span className={cn('font-mono text-[11px]', activeFile === f.file_path ? 'text-cyan-400' : 'text-zinc-400')}>
                  {f.file_path.split('/').pop()}
                </span>
                {f.symbol_count > 0 && <span className="ml-auto font-mono text-[9px] text-zinc-700">{f.symbol_count}</span>}
              </button>
            ))}
          </>
        )}
      </div>
    );
  }

  return <div>{topDirs.map(d => renderDir(d, 0))}</div>;
}
