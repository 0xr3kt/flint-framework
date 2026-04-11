import type Database from 'better-sqlite3';
import { getOpenConflicts } from './conflicts.js';
import { getFileOwners } from './file_history.js';

// ── Types ────────────────────────────────────────────────────────────────────

export interface AtlasNode {
  id: string;
  dir: string;
  active_prs: number;
  authors: string[];
  churn: number;
  conflict_severity: string | null;
  ownership: Array<{ author: string; weight: number }>;
  line_ranges: Record<string, Array<[number, number]>>;
}

export interface AtlasEdge {
  source: string;
  target: string;
  type: 'co-change' | 'conflict';
  weight: number;
  pr_numbers: number[];
  severity?: string;
  reasons?: string[];
}

export interface AtlasCluster {
  id: string;
  label: string;
  node_count: number;
  has_conflict: boolean;
}

export interface AtlasGraph {
  nodes: AtlasNode[];
  edges: AtlasEdge[];
  clusters: AtlasCluster[];
  meta: {
    total_files: number;
    total_prs: number;
    total_conflicts: number;
    generated_at: number;
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function dirFromPath(filePath: string): string {
  const parts = filePath.split('/');
  return parts.length >= 2 ? parts.slice(0, 2).join('/') : parts[0] ?? filePath;
}

function parseRangesField(raw: string | null): Array<[number, number]> {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as Array<[number, number] | { start: number; end: number }>;
    return arr.map(r => Array.isArray(r) ? r : [r.start, r.end]);
  } catch { return []; }
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function worstSeverity(a: string | null, b: string): string {
  if (!a) return b;
  return (SEVERITY_RANK[a] ?? 99) <= (SEVERITY_RANK[b] ?? 99) ? a : b;
}

// ── Main ─────────────────────────────────────────────────────────────────────

export function computeAtlasGraph(
  db: Database.Database,
  repo: string,
  focus?: string,
  depth?: number,
): AtlasGraph {
  const now = Math.floor(Date.now() / 1000);

  // Step 1: File nodes from active PRs
  const rows = db.prepare(`
    SELECT f.file_path, f.pr_number, f.author_login, f.additions, f.deletions,
           f.line_ranges, f.branch
    FROM file_touch_index f
    JOIN pull_requests p ON p.repo = f.repo AND p.pr_number = f.pr_number
    WHERE f.repo = ? AND p.state = 'open' AND p.is_stale = 0
  `).all(repo) as Array<{
    file_path: string; pr_number: number; author_login: string;
    additions: number; deletions: number; line_ranges: string | null; branch: string;
  }>;

  const nodeMap = new Map<string, {
    prs: Set<number>; authors: Set<string>; churn: number;
    ranges: Record<string, Array<[number, number]>>;
  }>();

  const totalPrSet = new Set<number>();

  for (const r of rows) {
    totalPrSet.add(r.pr_number);
    let entry = nodeMap.get(r.file_path);
    if (!entry) {
      entry = { prs: new Set(), authors: new Set(), churn: 0, ranges: {} };
      nodeMap.set(r.file_path, entry);
    }
    entry.prs.add(r.pr_number);
    entry.authors.add(r.author_login);
    entry.churn += r.additions + r.deletions;
    const parsed = parseRangesField(r.line_ranges);
    if (parsed.length > 0) entry.ranges[r.branch] = parsed;
  }

  // Step 2: Co-change edges
  const edgeRows = db.prepare(`
    SELECT a.file_path AS source, b.file_path AS target,
           COUNT(DISTINCT a.pr_number) AS weight,
           json_group_array(DISTINCT a.pr_number) AS pr_numbers
    FROM file_touch_index a
    JOIN file_touch_index b ON a.repo = b.repo AND a.pr_number = b.pr_number
         AND a.file_path < b.file_path
    JOIN pull_requests p ON p.repo = a.repo AND p.pr_number = a.pr_number
         AND p.state = 'open' AND p.is_stale = 0
    WHERE a.repo = ?
    GROUP BY a.file_path, b.file_path
  `).all(repo) as Array<{
    source: string; target: string; weight: number; pr_numbers: string;
  }>;

  // Hub detection: exclude files in >30% of PRs
  const totalPrs = totalPrSet.size || 1;
  const hubThreshold = Math.max(3, Math.ceil(totalPrs * 0.3));
  const hubFiles = new Set<string>();
  for (const [path, entry] of nodeMap) {
    if (entry.prs.size > hubThreshold) hubFiles.add(path);
  }

  // Build edges, cap per node
  const edgeCountPerNode = new Map<string, number>();
  const coChangeEdges: AtlasEdge[] = [];

  // Sort by weight desc so we keep the strongest
  const sortedEdgeRows = [...edgeRows].sort((a, b) => b.weight - a.weight);

  for (const e of sortedEdgeRows) {
    if (hubFiles.has(e.source) || hubFiles.has(e.target)) continue;
    const srcCount = edgeCountPerNode.get(e.source) ?? 0;
    const tgtCount = edgeCountPerNode.get(e.target) ?? 0;
    if (srcCount >= 8 || tgtCount >= 8) continue;

    const prNums: number[] = (() => {
      try { return JSON.parse(e.pr_numbers) as number[]; } catch { return []; }
    })();

    coChangeEdges.push({
      source: e.source,
      target: e.target,
      type: 'co-change',
      weight: e.weight,
      pr_numbers: prNums,
    });
    edgeCountPerNode.set(e.source, srcCount + 1);
    edgeCountPerNode.set(e.target, tgtCount + 1);
  }

  // Step 3: Conflict edges
  const conflicts = getOpenConflicts(db, repo);
  const conflictEdges: AtlasEdge[] = [];
  const nodeConflictSeverity = new Map<string, string>();

  for (const c of conflicts) {
    const files = Array.isArray(c.shared_files) ? c.shared_files : [];
    const reasons = Array.isArray(c.reasons) ? c.reasons : [];

    for (const f of files) {
      // Mark node severity
      const existing = nodeConflictSeverity.get(f) ?? null;
      nodeConflictSeverity.set(f, worstSeverity(existing, c.severity));
    }

    // Create edge between the two branches' authors (represented as file-to-file for first shared file)
    if (files.length > 0) {
      conflictEdges.push({
        source: files[0],
        target: files[0], // self-loop for same-file conflict
        type: 'conflict',
        weight: SEVERITY_RANK[c.severity] !== undefined ? 4 - (SEVERITY_RANK[c.severity] ?? 0) : 1,
        pr_numbers: [c.pr_number_a, c.pr_number_b],
        severity: c.severity,
        reasons,
      });
    }
  }

  // Step 4: Ownership (batch — only for nodes we have)
  const nodeIds = [...nodeMap.keys()];
  const ownershipMap = new Map<string, Array<{ author: string; weight: number }>>();
  for (const filePath of nodeIds) {
    const owners = getFileOwners(db, repo, filePath);
    if (owners.length > 0) {
      ownershipMap.set(filePath, owners.slice(0, 3).map(o => ({
        author: o.author_login,
        weight: o.total_lines,
      })));
    }
  }

  // Assemble nodes
  const nodes: AtlasNode[] = nodeIds.map(id => {
    const entry = nodeMap.get(id)!;
    return {
      id,
      dir: dirFromPath(id),
      active_prs: entry.prs.size,
      authors: [...entry.authors],
      churn: entry.churn,
      conflict_severity: nodeConflictSeverity.get(id) ?? null,
      ownership: ownershipMap.get(id) ?? [],
      line_ranges: entry.ranges,
    };
  });

  // Step 5: Clusters
  const clusterMap = new Map<string, { nodes: string[]; hasConflict: boolean }>();
  for (const node of nodes) {
    let cluster = clusterMap.get(node.dir);
    if (!cluster) {
      cluster = { nodes: [], hasConflict: false };
      clusterMap.set(node.dir, cluster);
    }
    cluster.nodes.push(node.id);
    if (node.conflict_severity) cluster.hasConflict = true;
  }

  const clusters: AtlasCluster[] = [...clusterMap.entries()].map(([id, c]) => ({
    id,
    label: id,
    node_count: c.nodes.length,
    has_conflict: c.hasConflict,
  }));

  // All edges combined
  let edges: AtlasEdge[] = [...coChangeEdges, ...conflictEdges];

  // Step 6: Focus filtering (BFS)
  let finalNodes = nodes;
  if (focus) {
    const reachable = graphNeighborhood({ nodes, edges, clusters, meta: { total_files: 0, total_prs: 0, total_conflicts: 0, generated_at: 0 } }, focus, depth ?? 3);
    const reachableSet = new Set(reachable);
    finalNodes = nodes.filter(n => reachableSet.has(n.id));
    edges = edges.filter(e => reachableSet.has(e.source) && reachableSet.has(e.target));
  }

  return {
    nodes: finalNodes,
    edges,
    clusters: focus ? clusters.filter(c => finalNodes.some(n => n.dir === c.id)) : clusters,
    meta: {
      total_files: finalNodes.length,
      total_prs: totalPrSet.size,
      total_conflicts: conflicts.length,
      generated_at: now,
    },
  };
}

// ── Graph Algorithms ─────────────────────────────────────────────────────────

/** BFS — returns node IDs reachable within N hops (includes the target itself) */
export function graphNeighborhood(graph: AtlasGraph, target: string, depth: number): string[] {
  // Build adjacency from co-change edges only
  const adj = new Map<string, Set<string>>();
  for (const e of graph.edges) {
    if (e.type !== 'co-change') continue;
    if (!adj.has(e.source)) adj.set(e.source, new Set());
    if (!adj.has(e.target)) adj.set(e.target, new Set());
    adj.get(e.source)!.add(e.target);
    adj.get(e.target)!.add(e.source);
  }

  // Also match by directory prefix if target looks like a dir
  const isDir = !target.includes('.') || target.endsWith('/');
  const startNodes: string[] = [];
  if (isDir) {
    const prefix = target.endsWith('/') ? target : target + '/';
    for (const n of graph.nodes) {
      if (n.id.startsWith(prefix) || n.dir === target) startNodes.push(n.id);
    }
  } else {
    const exists = graph.nodes.some(n => n.id === target);
    if (exists) startNodes.push(target);
  }

  if (startNodes.length === 0) return graph.nodes.map(n => n.id); // no match → return all

  const visited = new Set<string>(startNodes);
  let frontier = [...startNodes];

  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const nextFrontier: string[] = [];
    for (const node of frontier) {
      const neighbors = adj.get(node);
      if (!neighbors) continue;
      for (const nb of neighbors) {
        if (!visited.has(nb)) {
          visited.add(nb);
          nextFrontier.push(nb);
        }
      }
    }
    frontier = nextFrontier;
  }

  return [...visited];
}

/** Shortest co-change path between two files (BFS, unweighted) */
export function graphShortestPath(graph: AtlasGraph, from: string, to: string): string[] | null {
  if (from === to) return [from];

  const adj = new Map<string, Set<string>>();
  for (const e of graph.edges) {
    if (e.type !== 'co-change') continue;
    if (!adj.has(e.source)) adj.set(e.source, new Set());
    if (!adj.has(e.target)) adj.set(e.target, new Set());
    adj.get(e.source)!.add(e.target);
    adj.get(e.target)!.add(e.source);
  }

  const parent = new Map<string, string>();
  const visited = new Set<string>([from]);
  const queue = [from];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = adj.get(current);
    if (!neighbors) continue;

    for (const nb of neighbors) {
      if (visited.has(nb)) continue;
      visited.add(nb);
      parent.set(nb, current);

      if (nb === to) {
        // Reconstruct path
        const path = [to];
        let step = to;
        while (parent.has(step)) {
          step = parent.get(step)!;
          path.unshift(step);
        }
        return path;
      }
      queue.push(nb);
    }
  }

  return null; // not connected
}

/** All files in a directory cluster */
export function graphCluster(graph: AtlasGraph, dir: string): AtlasNode[] {
  return graph.nodes.filter(n => n.dir === dir);
}
