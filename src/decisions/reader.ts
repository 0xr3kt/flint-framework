import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DecisionRecord, DecisionType, DecisionStatus } from './writer.js';

export interface ReadDecisionsOptions {
  type?: DecisionType;
  status?: DecisionStatus;
  includePrivate?: boolean;
  limit?: number;
  includeSuperseded?: boolean;
}

/**
 * Reads all active decisions from .devsync/decisions/ (and optionally private decisions).
 * Filters out: expired, superseded (unless requested), rejected.
 */
export function readDecisions(
  repoRoot = process.cwd(),
  options: ReadDecisionsOptions = {},
): DecisionRecord[] {
  const { type, status, includePrivate = false, limit = 50, includeSuperseded = false } = options;

  const now = new Date();
  const allDecisions: DecisionRecord[] = [];

  // Collect from public decisions dir
  const publicDir = join(repoRoot, '.devsync', 'decisions');
  allDecisions.push(...readFromDir(publicDir));

  // Optionally collect from private decisions dir
  if (includePrivate) {
    const privateDir = join(homedir(), '.devsync', 'private-decisions');
    allDecisions.push(...readFromDir(privateDir));
  }

  // Sort by timestamp descending (most recent first)
  allDecisions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  // Collect all superseded IDs
  const supersededIds = new Set<string>();
  if (!includeSuperseded) {
    for (const d of allDecisions) {
      for (const sid of d.supersedes) {
        supersededIds.add(sid);
      }
    }
  }

  // Filter
  const filtered = allDecisions.filter((d) => {
    if (!includeSuperseded && supersededIds.has(d.id)) return false;
    if (d.expires_at && new Date(d.expires_at) < now) return false;
    if (d.status === 'rejected' && status !== 'rejected') return false;
    if (type && d.type !== type) return false;
    if (status && d.status !== status) return false;
    return true;
  });

  return filtered.slice(0, limit);
}

function readFromDir(dir: string): DecisionRecord[] {
  if (!existsSync(dir)) return [];

  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json') && !f.endsWith('.votes.json'))
      .flatMap((f) => {
        try {
          return [JSON.parse(readFileSync(join(dir, f), 'utf-8')) as DecisionRecord];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * Returns all decisions including superseded ones (for audit purposes).
 */
export function readAllDecisions(repoRoot = process.cwd()): DecisionRecord[] {
  return readDecisions(repoRoot, { includeSuperseded: true, includePrivate: true, limit: 200 });
}
