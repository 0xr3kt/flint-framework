/**
 * Community detection using Leiden-style modularity optimization.
 * Groups symbols into functional communities based on call/import edges.
 *
 * Pure implementation — no external graph library dependency.
 * Uses a simplified Louvain/Leiden approach:
 *   1. Build adjacency from symbol_refs
 *   2. Each node starts in its own community
 *   3. Iteratively move nodes to the community that maximizes modularity gain
 *   4. Repeat until convergence
 */
import type Database from 'better-sqlite3';

export interface Community {
  id: number;
  label: string;
  symbolCount: number;
  cohesion: number;      // ratio of internal edges to total edges (0-1)
  members: string[];     // symbol IDs
}

export interface CommunityResult {
  communities: Community[];
  memberships: Map<string, number>; // symbolId → communityId
  modularity: number;
}

export interface StoredCommunityResult {
  communities: Community[];
  modularity: number;
  total: number;
}

interface AdjNode {
  id: string;
  neighbors: Map<string, number>; // neighborId → edge weight
  degree: number;
}

/**
 * Detect functional communities in the code graph.
 */
export function detectCommunities(db: Database.Database, repo: string): CommunityResult {
  // ── Build adjacency graph ─────────────────────────────────────────────

  const nodes = new Map<string, AdjNode>();

  // Get all function/method/class symbols
  const symbols = db.prepare(`
    SELECT id, name, kind, file_path FROM symbols
    WHERE repo = ? AND kind IN ('function', 'method', 'class', 'interface')
  `).all(repo) as Array<{ id: string; name: string; kind: string; file_path: string }>;

  for (const sym of symbols) {
    nodes.set(sym.id, { id: sym.id, neighbors: new Map(), degree: 0 });
  }

  // Add edges from symbol_refs (calls, imports, extends, implements)
  const edges = db.prepare(`
    SELECT source_id, target_id, confidence FROM symbol_refs
    WHERE repo = ? AND type IN ('calls', 'extends', 'implements') AND confidence >= 0.5
  `).all(repo) as Array<{ source_id: string; target_id: string; confidence: number }>;

  let totalWeight = 0;
  for (const edge of edges) {
    const src = nodes.get(edge.source_id);
    const tgt = nodes.get(edge.target_id);
    if (!src || !tgt || src === tgt) continue;

    const weight = edge.confidence;
    src.neighbors.set(tgt.id, (src.neighbors.get(tgt.id) ?? 0) + weight);
    tgt.neighbors.set(src.id, (tgt.neighbors.get(src.id) ?? 0) + weight);
    src.degree += weight;
    tgt.degree += weight;
    totalWeight += weight;
  }

  if (totalWeight === 0 || nodes.size === 0) {
    return { communities: [], memberships: new Map(), modularity: 0 };
  }

  // ── Louvain-style modularity optimization ─────────────────────────────

  const membership = new Map<string, number>();
  let nextCommunityId = 0;

  // Phase 1: Each node in its own community
  for (const [id] of nodes) {
    membership.set(id, nextCommunityId++);
  }

  // Community aggregates
  const communityDegree = new Map<number, number>(); // sum of degrees in community
  const communityInternalWeight = new Map<number, number>(); // sum of internal edge weights

  for (const [id, node] of nodes) {
    const c = membership.get(id)!;
    communityDegree.set(c, (communityDegree.get(c) ?? 0) + node.degree);
    // Internal weight: edges to nodes in same community (initially 0 since all alone)
    communityInternalWeight.set(c, 0);
  }

  const m2 = 2 * totalWeight; // 2m
  const resolution = nodes.size > 5000 ? 2.0 : 1.0;
  const maxIterations = nodes.size > 5000 ? 3 : 10;

  // Iterative optimization
  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;

    for (const [nodeId, node] of nodes) {
      const currentCom = membership.get(nodeId)!;

      // Calculate weight to each neighboring community
      const neighborComWeights = new Map<number, number>();
      for (const [neighborId, weight] of node.neighbors) {
        const neighborCom = membership.get(neighborId)!;
        neighborComWeights.set(neighborCom, (neighborComWeights.get(neighborCom) ?? 0) + weight);
      }

      // Calculate modularity gain for moving to each neighboring community
      let bestCom = currentCom;
      let bestGain = 0;

      const ki = node.degree;
      const kiIn = neighborComWeights.get(currentCom) ?? 0;

      // Remove node from current community
      const sigmaTotCurrent = communityDegree.get(currentCom)! - ki;

      for (const [candidateCom, kiCandidate] of neighborComWeights) {
        if (candidateCom === currentCom) continue;

        const sigmaTotCandidate = communityDegree.get(candidateCom)!;

        // Modularity gain = [kiCandidate/m - resolution * sigmaTot * ki / (2m²)]
        //                  - [kiIn/m - resolution * sigmaTotCurrent * ki / (2m²)]
        const gain =
          (kiCandidate - kiIn) / m2
          - resolution * ki * (sigmaTotCandidate - sigmaTotCurrent) / (m2 * m2);

        if (gain > bestGain) {
          bestGain = gain;
          bestCom = candidateCom;
        }
      }

      if (bestCom !== currentCom) {
        // Move node to best community
        membership.set(nodeId, bestCom);

        // Update community aggregates
        communityDegree.set(currentCom, communityDegree.get(currentCom)! - ki);
        communityDegree.set(bestCom, communityDegree.get(bestCom)! + ki);

        moved = true;
      }
    }

    if (!moved) break;
  }

  // ── Build community results ───────────────────────────────────────────

  const communityMembers = new Map<number, string[]>();
  for (const [id, comId] of membership) {
    const members = communityMembers.get(comId) ?? [];
    members.push(id);
    communityMembers.set(comId, members);
  }

  // Symbol info lookup
  const symbolInfo = new Map<string, { name: string; file_path: string }>();
  for (const sym of symbols) {
    symbolInfo.set(sym.id, { name: sym.name, file_path: sym.file_path });
  }

  const communities: Community[] = [];
  let totalModularity = 0;

  for (const [comId, members] of communityMembers) {
    if (members.length < 2) continue; // Skip singletons

    // Calculate cohesion: internal edges / total edges from community
    let internalEdges = 0;
    let totalEdges = 0;
    const memberSet = new Set(members);

    for (const memberId of members) {
      const node = nodes.get(memberId);
      if (!node) continue;
      for (const [neighborId, weight] of node.neighbors) {
        totalEdges += weight;
        if (memberSet.has(neighborId)) internalEdges += weight;
      }
    }

    const cohesion = totalEdges > 0 ? internalEdges / totalEdges : 0;

    // Generate label from most common directory
    const dirCounts = new Map<string, number>();
    for (const memberId of members) {
      const info = symbolInfo.get(memberId);
      if (!info) continue;
      const parts = info.file_path.split('/');
      const dir = parts.length > 1 ? parts.slice(0, 2).join('/') : parts[0] ?? '.';
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
    }

    let label = `cluster_${comId}`;
    let maxCount = 0;
    const skipDirs = new Set(['src', 'lib', 'core', 'app', 'test', 'tests']);
    for (const [dir, count] of dirCounts) {
      const dirName = dir.split('/').pop() ?? dir;
      if (count > maxCount && !skipDirs.has(dirName)) {
        maxCount = count;
        label = dir;
      }
    }

    // Modularity contribution
    const Sc = communityDegree.get(comId) ?? 0;
    totalModularity += internalEdges / m2 - Math.pow(Sc / m2, 2);

    communities.push({
      id: comId,
      label,
      symbolCount: members.length,
      cohesion,
      members,
    });
  }

  // Sort by size descending
  communities.sort((a, b) => b.symbolCount - a.symbolCount);

  return { communities, memberships: membership, modularity: totalModularity };
}

/**
 * Store community results in the database.
 */
export function storeCommunities(db: Database.Database, repo: string, result: CommunityResult): void {
  const existingSchema = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'communities'",
  ).get() as { sql: string } | undefined;
  if (
    existingSchema &&
    !/PRIMARY\s+KEY\s*\(\s*repo\s*,\s*id\s*\)/i.test(existingSchema.sql)
  ) {
    db.exec(`
      DROP TABLE IF EXISTS community_members;
      DROP TABLE IF EXISTS community_stats;
      DROP TABLE IF EXISTS communities;
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS communities (
      id INTEGER NOT NULL,
      repo TEXT NOT NULL,
      label TEXT NOT NULL,
      symbol_count INTEGER DEFAULT 0,
      cohesion REAL DEFAULT 0,
      PRIMARY KEY (repo, id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS community_members (
      repo TEXT NOT NULL,
      community_id INTEGER NOT NULL,
      symbol_id TEXT NOT NULL,
      PRIMARY KEY (repo, symbol_id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS community_stats (
      repo TEXT PRIMARY KEY,
      modularity REAL NOT NULL DEFAULT 0
    )
  `);

  db.transaction(() => {
    db.prepare('DELETE FROM communities WHERE repo = ?').run(repo);
    db.prepare('DELETE FROM community_members WHERE repo = ?').run(repo);
    db.prepare('DELETE FROM community_stats WHERE repo = ?').run(repo);

    const insertCom = db.prepare('INSERT INTO communities (id, repo, label, symbol_count, cohesion) VALUES (?, ?, ?, ?, ?)');
    const insertMem = db.prepare('INSERT OR IGNORE INTO community_members (repo, community_id, symbol_id) VALUES (?, ?, ?)');

    for (const com of result.communities) {
      insertCom.run(com.id, repo, com.label, com.symbolCount, com.cohesion);
      for (const memberId of com.members) {
        insertMem.run(repo, com.id, memberId);
      }
    }
    db.prepare(
      'INSERT INTO community_stats (repo, modularity) VALUES (?, ?)',
    ).run(repo, result.modularity);
  })();
}

/**
 * Read the community index produced during repository indexing.
 * Query-time tools must never rerun graph clustering.
 */
export function getStoredCommunities(
  db: Database.Database,
  repo: string,
  limit = 100,
  memberLimit = 50,
): StoredCommunityResult {
  const table = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'communities'",
  ).get();
  if (!table) return { communities: [], modularity: 0, total: 0 };

  const total = (db.prepare(
    'SELECT COUNT(*) AS count FROM communities WHERE repo = ?',
  ).get(repo) as { count: number }).count;
  const rows = db.prepare(`
    SELECT id, label, symbol_count, cohesion
    FROM communities
    WHERE repo = ?
    ORDER BY symbol_count DESC, id
    LIMIT ?
  `).all(repo, Math.max(0, limit)) as Array<{
    id: number;
    label: string;
    symbol_count: number;
    cohesion: number;
  }>;

  const members = new Map<number, string[]>();
  if (rows.length > 0 && memberLimit > 0) {
    const placeholders = rows.map(() => '?').join(',');
    const memberRows = db.prepare(`
      SELECT community_id, symbol_id
      FROM (
        SELECT community_id, symbol_id,
               ROW_NUMBER() OVER (
                 PARTITION BY community_id
                 ORDER BY symbol_id
               ) AS member_rank
        FROM community_members
        WHERE repo = ? AND community_id IN (${placeholders})
      )
      WHERE member_rank <= ?
      ORDER BY community_id, member_rank
    `).all(repo, ...rows.map((row) => row.id), memberLimit) as Array<{
      community_id: number;
      symbol_id: string;
    }>;
    for (const member of memberRows) {
      const list = members.get(member.community_id) ?? [];
      list.push(member.symbol_id);
      members.set(member.community_id, list);
    }
  }

  const statsTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'community_stats'",
  ).get();
  const modularity = statsTable
    ? (db.prepare(
        'SELECT modularity FROM community_stats WHERE repo = ?',
      ).get(repo) as { modularity: number } | undefined)?.modularity ?? 0
    : 0;

  return {
    communities: rows.map((row) => ({
      id: row.id,
      label: row.label,
      symbolCount: row.symbol_count,
      cohesion: row.cohesion,
      members: members.get(row.id) ?? [],
    })),
    modularity,
    total,
  };
}
