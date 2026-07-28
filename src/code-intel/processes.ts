/**
 * Process/flow detection — traces execution paths from entry points.
 *
 * Entry points: exported functions, route handlers, main(), CLI commands
 * BFS from each entry point through call edges → trace execution flow.
 * Filters: only keep flows with 3+ steps (genuine execution paths).
 */
import type Database from 'better-sqlite3';
import { scoreEntryPoint } from './entry-points.js';

export interface ProcessFlow {
  id: string;
  label: string;
  entryPointId: string;
  entryPointName: string;
  terminalId: string;
  terminalName: string;
  stepCount: number;
  trace: ProcessStep[];
}

export interface ProcessStep {
  symbolId: string;
  name: string;
  kind: string;
  filePath: string;
  step: number;
}

export interface ProcessDetectionResult {
  processes: ProcessFlow[];
  stats: {
    totalProcesses: number;
    avgStepCount: number;
    entryPointCount: number;
  };
}

interface SymbolRow {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  is_exported: number;
}

const MAX_TRACE_DEPTH = 10;
const MAX_BRANCHING = 4;
const MAX_PROCESSES = 75;
const MIN_STEPS = 3;
const MIN_CONFIDENCE = 0.5;

/**
 * Detect execution flows in the codebase.
 */
export function detectProcesses(db: Database.Database, repo: string): ProcessDetectionResult {
  // ── Build call adjacency ──────────────────────────────────────────────

  const callEdges = db.prepare(`
    SELECT source_id, target_id FROM symbol_refs
    WHERE repo = ? AND type = 'calls' AND confidence >= ?
  `).all(repo, MIN_CONFIDENCE) as Array<{ source_id: string; target_id: string }>;

  const adjacency = new Map<string, string[]>();
  const callerCount = new Map<string, number>();
  const calleeCount = new Map<string, number>();

  for (const edge of callEdges) {
    const callees = adjacency.get(edge.source_id) ?? [];
    callees.push(edge.target_id);
    adjacency.set(edge.source_id, callees);

    callerCount.set(edge.target_id, (callerCount.get(edge.target_id) ?? 0) + 1);
    calleeCount.set(edge.source_id, (calleeCount.get(edge.source_id) ?? 0) + 1);
  }

  // ── Find entry points ─────────────────────────────────────────────────

  const symbols = db.prepare(`
    SELECT id, name, kind, file_path, is_exported FROM symbols
    WHERE repo = ? AND kind IN ('function', 'method')
  `).all(repo) as SymbolRow[];

  const symbolMap = new Map<string, SymbolRow>();
  for (const sym of symbols) symbolMap.set(sym.id, sym);

  // Score entry points using enhanced per-language pattern matching
  const scored: Array<{ id: string; score: number }> = [];

  // Detect language from file extension
  const langFromExt = (fp: string): string | null => {
    const ext = fp.split('.').pop()?.toLowerCase();
    const map: Record<string, string> = {
      ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
      py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
      cs: 'c_sharp', rb: 'ruby', php: 'php', swift: 'swift',
      c: 'c', cpp: 'cpp', cc: 'cpp', h: 'c', hpp: 'cpp',
    };
    return ext ? map[ext] ?? null : null;
  };

  for (const sym of symbols) {
    const callers = callerCount.get(sym.id) ?? 0;
    const callees = calleeCount.get(sym.id) ?? 0;
    if (callees === 0) continue; // No callees = not an entry point

    const ep = scoreEntryPoint(
      sym.name, sym.file_path, sym.kind,
      sym.is_exported === 1,
      callers, callees,
      langFromExt(sym.file_path),
    );

    if (ep.score > 0) {
      scored.push({ id: sym.id, score: ep.score });
    }
  }

  // Sort by score descending, take top 200
  scored.sort((a, b) => b.score - a.score);
  const entryPoints = scored.slice(0, 200);

  // ── BFS trace from each entry point ───────────────────────────────────

  const allTraces: Array<{ entry: string; trace: string[] }> = [];

  for (const ep of entryPoints) {
    const traces = traceFromEntryPoint(ep.id, adjacency);
    for (const trace of traces) {
      if (trace.length >= MIN_STEPS) {
        allTraces.push({ entry: ep.id, trace });
      }
    }
  }

  // ── Deduplicate ───────────────────────────────────────────────────────

  // Sort by length descending
  allTraces.sort((a, b) => b.trace.length - a.trace.length);

  // Remove traces that are subsets of longer ones
  const kept: Array<{ entry: string; trace: string[] }> = [];
  const traceStrings = new Set<string>();

  for (const t of allTraces) {
    const traceStr = t.trace.join('→');
    let isSubset = false;
    for (const existing of traceStrings) {
      if (existing.includes(traceStr)) {
        isSubset = true;
        break;
      }
    }
    if (!isSubset) {
      kept.push(t);
      traceStrings.add(traceStr);
    }
    if (kept.length >= MAX_PROCESSES) break;
  }

  // Also deduplicate by (entry, terminal) — keep longest
  const byEndpoints = new Map<string, { entry: string; trace: string[] }>();
  for (const t of kept) {
    const terminal = t.trace[t.trace.length - 1]!;
    const key = `${t.entry}→${terminal}`;
    const existing = byEndpoints.get(key);
    if (!existing || t.trace.length > existing.trace.length) {
      byEndpoints.set(key, t);
    }
  }

  // ── Build process results ─────────────────────────────────────────────

  const processes: ProcessFlow[] = [];
  let flowId = 0;

  for (const [, t] of byEndpoints) {
    const entrySym = symbolMap.get(t.entry);
    const terminalSym = symbolMap.get(t.trace[t.trace.length - 1]!);
    if (!entrySym || !terminalSym) continue;

    const trace: ProcessStep[] = t.trace.map((id, i) => {
      const sym = symbolMap.get(id);
      return {
        symbolId: id,
        name: sym?.name ?? '?',
        kind: sym?.kind ?? '?',
        filePath: sym?.file_path ?? '?',
        step: i + 1,
      };
    });

    // Generate label from entry → terminal
    const label = `${entrySym.name} → ${terminalSym.name}`;

    processes.push({
      id: `process_${flowId++}`,
      label,
      entryPointId: t.entry,
      entryPointName: entrySym.name,
      terminalId: t.trace[t.trace.length - 1]!,
      terminalName: terminalSym.name,
      stepCount: trace.length,
      trace,
    });
  }

  // Sort by step count descending
  processes.sort((a, b) => b.stepCount - a.stepCount);

  const avgStepCount = processes.length > 0
    ? processes.reduce((sum, p) => sum + p.stepCount, 0) / processes.length
    : 0;

  return {
    processes,
    stats: {
      totalProcesses: processes.length,
      avgStepCount: Math.round(avgStepCount * 10) / 10,
      entryPointCount: entryPoints.length,
    },
  };
}

/**
 * BFS trace from an entry point through call edges.
 * Returns multiple traces (one per distinct path to a terminal node).
 */
function traceFromEntryPoint(
  entryId: string,
  adjacency: Map<string, string[]>,
): string[][] {
  const traces: string[][] = [];
  const queue: Array<{ path: string[] }> = [{ path: [entryId] }];

  while (queue.length > 0) {
    const { path } = queue.shift()!;
    const current = path[path.length - 1]!;

    if (path.length > MAX_TRACE_DEPTH) {
      traces.push(path);
      continue;
    }

    const callees = adjacency.get(current) ?? [];
    const validCallees = callees.filter(c => !path.includes(c)); // no cycles

    if (validCallees.length === 0) {
      // Terminal node
      traces.push(path);
      continue;
    }

    // Limit branching
    const limited = validCallees.slice(0, MAX_BRANCHING);
    for (const callee of limited) {
      queue.push({ path: [...path, callee] });
    }

    // Guard: don't explode
    if (queue.length > 1000) {
      // Flush remaining as-is
      for (const item of queue) {
        if (item.path.length >= MIN_STEPS) traces.push(item.path);
      }
      break;
    }
  }

  return traces;
}
