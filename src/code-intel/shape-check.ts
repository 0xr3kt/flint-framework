/**
 * Shape check + API impact analysis.
 *
 * shape_check: For each route handler, extract the response shape (fields returned
 * in JSON responses) and compare against property accesses by consumer code. Flag
 * mismatches where a consumer accesses a field the handler doesn't return.
 *
 * api_impact: For an API route, show what callers would be affected by a change
 * to its response shape or signature.
 */
import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ShapeField {
  name: string;
  line: number;
  source: 'response' | 'body' | 'query' | 'param';
}

export interface ConsumerAccess {
  file_path: string;
  line: number;
  access_path: string; // e.g., "user.email"
  variable_name: string;
  field_name: string;
}

export interface ShapeCheckResult {
  route: {
    path: string;
    method: string;
    handlerId: string;
    handlerName: string;
    filePath: string;
  };
  response_fields: ShapeField[];
  consumer_accesses: ConsumerAccess[];
  mismatches: Array<{
    consumer_file: string;
    consumer_line: number;
    accessed_field: string;
    reason: string;
  }>;
}

export interface ApiImpactResult {
  route: {
    path: string;
    method: string;
    handlerName: string;
    filePath: string;
  };
  handler: {
    callers: Array<{ symbolId: string; name: string; filePath: string; line: number }>;
    callees: Array<{ symbolId: string; name: string; filePath: string; line: number }>;
  };
  consumers: ConsumerAccess[];
  risk: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
}

/**
 * Check all routes in the repo for response-shape vs consumer-access mismatches.
 */
export function shapeCheck(
  db: Database.Database,
  repo: string,
  repoPath: string,
): ShapeCheckResult[] {
  const results: ShapeCheckResult[] = [];

  // Get all routes
  const routes = db.prepare(`
    SELECT s.id, s.name, s.file_path, s.start_line,
           sr.source_id as handler_id
    FROM symbols s
    LEFT JOIN symbol_refs sr ON sr.target_id = s.id AND sr.type = 'handles_route' AND sr.repo = ?
    WHERE s.repo = ? AND s.kind = 'route'
  `).all(repo, repo) as Array<{
    id: string; name: string; file_path: string; start_line: number;
    handler_id: string | null;
  }>;

  if (routes.length === 0) return [];

  for (const route of routes) {
    if (!route.handler_id) continue;

    const handler = db.prepare(
      'SELECT id, name, file_path, content, start_line, end_line FROM symbols WHERE id = ?'
    ).get(route.handler_id) as {
      id: string; name: string; file_path: string;
      content: string | null; start_line: number; end_line: number;
    } | undefined;

    if (!handler) continue;

    // Parse route name: "GET /api/users"
    const [method, ...pathParts] = route.name.split(' ');
    const routePath = pathParts.join(' ');

    // Extract response fields from handler content
    const response_fields = extractResponseFields(handler.content ?? '');

    // Find consumer accesses: look for patterns like `data.field`, `response.field`
    const consumer_accesses: ConsumerAccess[] = [];
    const mismatches: ShapeCheckResult['mismatches'] = [];

    // Heuristic: scan all files for fetch/axios calls to this route path
    const allFiles = db.prepare(`
      SELECT DISTINCT file_path FROM symbols WHERE repo = ?
    `).all(repo) as Array<{ file_path: string }>;

    const pathPattern = routePath.replace(/:\w+/g, '[^/]+').replace(/\//g, '\\/');
    const callRegex = new RegExp(`(?:fetch|axios|request|get|post|put|delete|patch)\\s*\\(\\s*['"\`][^'"\`]*${pathPattern}`, 'g');

    for (const { file_path } of allFiles) {
      if (file_path === handler.file_path) continue;
      try {
        const content = readFileSync(join(repoPath, file_path), 'utf-8');
        const lines = content.split('\n');

        for (let i = 0; i < lines.length; i++) {
          if (callRegex.test(lines[i])) {
            callRegex.lastIndex = 0;
            // Look ahead for .then / await → data.field access patterns
            for (let j = i; j < Math.min(i + 30, lines.length); j++) {
              const accessMatches = [...lines[j].matchAll(/\b(\w+)\.(\w+)\b/g)];
              for (const m of accessMatches) {
                const varName = m[1];
                const fieldName = m[2];
                // Skip common non-data patterns
                if (['this', 'self', 'console', 'process', 'window', 'document'].includes(varName)) continue;
                if (['then', 'catch', 'finally', 'forEach', 'map', 'filter'].includes(fieldName)) continue;

                consumer_accesses.push({
                  file_path,
                  line: j + 1,
                  access_path: `${varName}.${fieldName}`,
                  variable_name: varName,
                  field_name: fieldName,
                });

                // Check if field is in response_fields
                const hasField = response_fields.some(f => f.name === fieldName);
                if (!hasField && response_fields.length > 0) {
                  mismatches.push({
                    consumer_file: file_path,
                    consumer_line: j + 1,
                    accessed_field: fieldName,
                    reason: `Handler does not return "${fieldName}"`,
                  });
                }
              }
            }
          }
          callRegex.lastIndex = 0;
        }
      } catch { /* skip */ }
    }

    results.push({
      route: {
        path: routePath,
        method,
        handlerId: handler.id,
        handlerName: handler.name,
        filePath: handler.file_path,
      },
      response_fields,
      consumer_accesses,
      mismatches,
    });
  }

  return results;
}

/**
 * Extract response shape fields from handler source code.
 * Looks for:
 *   - res.json({ ... })
 *   - return { ... }
 *   - return res.status(...).json({ ... })
 *   - NextResponse.json({ ... })
 *   - JsonResponse({ ... })
 */
function extractResponseFields(content: string): ShapeField[] {
  const fields: ShapeField[] = [];
  const seen = new Set<string>();

  // Find json/return object literals
  const jsonObjectRegex = /(?:\.json|return|JsonResponse|NextResponse\.json)\s*\(\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
  const lines = content.split('\n');

  let match: RegExpExecArray | null;
  while ((match = jsonObjectRegex.exec(content)) !== null) {
    const objectBody = match[1];
    const linesBefore = content.slice(0, match.index).split('\n');
    const line = linesBefore.length;

    // Extract keys: "key: value" or "key," or "key\n"
    const keyRegex = /(?:^|[,{])\s*(\w+)\s*[:,\}]/g;
    let keyMatch: RegExpExecArray | null;
    while ((keyMatch = keyRegex.exec(objectBody)) !== null) {
      const name = keyMatch[1];
      if (seen.has(name)) continue;
      seen.add(name);
      fields.push({ name, line, source: 'response' });
    }
  }

  return fields;
}

/**
 * Compute API impact for a specific route — show what breaks if it changes.
 */
export function apiImpact(
  db: Database.Database,
  repo: string,
  repoPath: string,
  routePath: string,
  method?: string,
): ApiImpactResult | null {
  // Find the route
  const routeName = method ? `${method.toUpperCase()} ${routePath}` : null;
  const route = routeName
    ? db.prepare(
        `SELECT id, name, file_path, start_line FROM symbols WHERE repo = ? AND kind = 'route' AND name = ?`
      ).get(repo, routeName) as { id: string; name: string; file_path: string; start_line: number } | undefined
    : db.prepare(
        `SELECT id, name, file_path, start_line FROM symbols WHERE repo = ? AND kind = 'route' AND name LIKE ?`
      ).get(repo, `%${routePath}`) as { id: string; name: string; file_path: string; start_line: number } | undefined;

  if (!route) return null;

  // Get handler via handles_route edge
  const handlerRow = db.prepare(
    `SELECT s.id, s.name, s.file_path, s.start_line
     FROM symbol_refs sr
     JOIN symbols s ON s.id = sr.source_id
     WHERE sr.repo = ? AND sr.target_id = ? AND sr.type = 'handles_route'
     LIMIT 1`
  ).get(repo, route.id) as { id: string; name: string; file_path: string; start_line: number } | undefined;

  if (!handlerRow) return null;

  // Get callers of handler
  const callers = db.prepare(
    `SELECT DISTINCT s.id as symbolId, s.name, s.file_path as filePath, s.start_line as line
     FROM symbol_refs sr
     JOIN symbols s ON s.id = sr.source_id
     WHERE sr.repo = ? AND sr.target_id = ? AND sr.type = 'calls'
     LIMIT 50`
  ).all(repo, handlerRow.id) as Array<{ symbolId: string; name: string; filePath: string; line: number }>;

  // Get callees of handler
  const callees = db.prepare(
    `SELECT DISTINCT s.id as symbolId, s.name, s.file_path as filePath, s.start_line as line
     FROM symbol_refs sr
     JOIN symbols s ON s.id = sr.target_id
     WHERE sr.repo = ? AND sr.source_id = ? AND sr.type = 'calls'
     LIMIT 50`
  ).all(repo, handlerRow.id) as Array<{ symbolId: string; name: string; filePath: string; line: number }>;

  // Run shape check for THIS route only
  const shapes = shapeCheck(db, repo, repoPath).filter(s => s.route.handlerId === handlerRow.id);
  const consumers = shapes[0]?.consumer_accesses ?? [];

  // Risk scoring
  let risk: ApiImpactResult['risk'] = 'LOW';
  const totalImpact = callers.length + consumers.length;
  if (totalImpact >= 30) risk = 'CRITICAL';
  else if (totalImpact >= 15) risk = 'HIGH';
  else if (totalImpact >= 5) risk = 'MEDIUM';

  const [m, ...pathParts] = route.name.split(' ');
  return {
    route: {
      path: pathParts.join(' '),
      method: m,
      handlerName: handlerRow.name,
      filePath: handlerRow.file_path,
    },
    handler: { callers, callees },
    consumers,
    risk,
  };
}
