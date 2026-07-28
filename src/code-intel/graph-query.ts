/**
 * Cypher-like graph query DSL for code graph traversal.
 *
 * A simplified Cypher-inspired query language that translates to SQL over our
 * symbols + symbol_refs tables. Supports basic MATCH patterns without the full
 * complexity of real Cypher.
 *
 * Example queries:
 *   MATCH (a:class)-[:extends]->(b:class) WHERE b.name = "Base" RETURN a.name
 *   MATCH (m:method)-[:calls]->(t:method) WHERE m.name = "handleRequest" RETURN t.name
 *   MATCH (s:function) WHERE s.is_exported = 1 AND s.caller_count = 0 RETURN s
 *
 * Limitations vs real Cypher:
 *   - Single-hop patterns (use subqueries for multi-hop)
 *   - No variable-length paths (use impact or trace instead)
 *   - No CREATE/MERGE/DELETE (read-only)
 *   - No complex WHERE subqueries
 */
import type Database from 'better-sqlite3';

export interface GraphQueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  query: string;
  rowCount: number;
}

interface ParsedPattern {
  alias: string;
  label?: string;
  relType?: string;
  dir?: 'forward' | 'backward' | 'both';
}

/**
 * Parse a simplified Cypher-like query into SQL.
 */
export function runGraphQuery(
  db: Database.Database,
  repo: string,
  query: string,
  limit = 100,
): GraphQueryResult {
  const trimmed = query.trim().replace(/\s+/g, ' ');

  // Regex-based parser — handles the common case
  // MATCH (alias:label)-[:rel]->(alias2:label2) WHERE ... RETURN cols [LIMIT N]
  const matchPattern = /^MATCH\s+(?<pattern>\([^)]+\)(?:[-<]-?\[[^\]]*\]-?[->]?\([^)]+\))?)\s*(?:WHERE\s+(?<where>.+?))?\s+RETURN\s+(?<ret>.+?)(?:\s+LIMIT\s+(?<limit>\d+))?\s*$/i;
  const match = trimmed.match(matchPattern);

  if (!match) {
    throw new Error(
      'Query must match: MATCH (a:label)-[:rel]->(b:label) [WHERE ...] RETURN ...'
    );
  }

  const patternStr = match.groups!.pattern;
  const whereStr = match.groups!.where ?? null;
  const returnStr = match.groups!.ret.trim();
  const limitNum = match.groups!.limit ? parseInt(match.groups!.limit, 10) : limit;

  // Parse the pattern: (a:class)-[:extends]->(b:class)
  const nodes: ParsedPattern[] = [];
  const relTypes: string[] = [];
  const nodeRegex = /\((\w+)(?::(\w+))?\)/g;
  let nodeMatch: RegExpExecArray | null;
  while ((nodeMatch = nodeRegex.exec(patternStr)) !== null) {
    nodes.push({ alias: nodeMatch[1], label: nodeMatch[2] });
  }

  const relRegex = /-\[:(\w+)\]->|<-\[:(\w+)\]-|-\[:(\w+)\]-/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relRegex.exec(patternStr)) !== null) {
    const relType = relMatch[1] ?? relMatch[2] ?? relMatch[3];
    relTypes.push(relType);
  }

  // Build SQL
  let sql: string;
  const params: unknown[] = [];

  if (nodes.length === 1) {
    // Node-only query
    const [n] = nodes;
    const cols = buildReturnColumns(returnStr, [n]);
    sql = `SELECT ${cols} FROM symbols ${n.alias} WHERE ${n.alias}.repo = ?`;
    params.push(repo);
    if (n.label) {
      sql += ` AND ${n.alias}.kind = ?`;
      params.push(n.label);
    }
  } else if (nodes.length === 2 && relTypes.length === 1) {
    // Single-hop traversal
    const [a, b] = nodes;
    const relType = relTypes[0];
    const cols = buildReturnColumns(returnStr, [a, b]);

    // Determine direction from pattern string
    const forward = patternStr.includes(`-[:${relType}]->`);
    const backward = patternStr.includes(`<-[:${relType}]-`);

    if (forward || !backward) {
      sql = `
        SELECT ${cols}
        FROM symbols ${a.alias}
        JOIN symbol_refs sr ON sr.source_id = ${a.alias}.id AND sr.type = ? AND sr.repo = ?
        JOIN symbols ${b.alias} ON ${b.alias}.id = sr.target_id
        WHERE ${a.alias}.repo = ?
      `;
      params.push(relType, repo, repo);
    } else {
      sql = `
        SELECT ${cols}
        FROM symbols ${a.alias}
        JOIN symbol_refs sr ON sr.target_id = ${a.alias}.id AND sr.type = ? AND sr.repo = ?
        JOIN symbols ${b.alias} ON ${b.alias}.id = sr.source_id
        WHERE ${a.alias}.repo = ?
      `;
      params.push(relType, repo, repo);
    }

    if (a.label) { sql += ` AND ${a.alias}.kind = ?`; params.push(a.label); }
    if (b.label) { sql += ` AND ${b.alias}.kind = ?`; params.push(b.label); }
  } else {
    throw new Error('Only single-hop patterns supported. Use trace or impact for multi-hop.');
  }

  // Add WHERE clause
  if (whereStr) {
    const { sql: whereSql, params: whereParams } = buildWhereClause(whereStr, nodes);
    sql += ` AND ${whereSql}`;
    params.push(...whereParams);
  }

  sql += ` LIMIT ?`;
  params.push(Math.min(limitNum, 500));

  // Execute
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];

  return {
    columns,
    rows,
    query: trimmed,
    rowCount: rows.length,
  };
}

/**
 * Build SELECT column list from RETURN clause.
 * Examples: "a", "a.name", "a.name, b.file_path", "*"
 */
function buildReturnColumns(returnStr: string, nodes: ParsedPattern[]): string {
  const parts = returnStr.split(',').map(p => p.trim());
  const cols: string[] = [];

  for (const part of parts) {
    if (part === '*') {
      for (const n of nodes) {
        cols.push(`${n.alias}.id as ${n.alias}_id`);
        cols.push(`${n.alias}.name as ${n.alias}_name`);
        cols.push(`${n.alias}.kind as ${n.alias}_kind`);
        cols.push(`${n.alias}.file_path as ${n.alias}_file`);
      }
    } else if (part.includes('.')) {
      const [alias, field] = part.split('.');
      const safeField = sanitizeColumn(field);
      cols.push(`${alias}.${safeField} as ${alias}_${safeField}`);
    } else {
      // Whole node alias — expand to key fields
      const n = nodes.find(nn => nn.alias === part);
      if (n) {
        cols.push(`${n.alias}.name as ${n.alias}_name`);
        cols.push(`${n.alias}.file_path as ${n.alias}_file`);
        cols.push(`${n.alias}.start_line as ${n.alias}_line`);
      }
    }
  }

  return cols.length > 0 ? cols.join(', ') : '*';
}

/**
 * Parse a WHERE clause into SQL + params, with alias validation.
 * Supports: a.name = "Foo", a.is_exported = 1, AND/OR, comparisons.
 */
function buildWhereClause(
  whereStr: string,
  nodes: ParsedPattern[],
): { sql: string; params: unknown[] } {
  const allowedAliases = new Set(nodes.map(n => n.alias));
  const params: unknown[] = [];

  // Tokenize very simply: find all `alias.col OP value` triples
  // Replace each match with `alias.col ?` and push value to params
  const triplet = /(\w+)\.(\w+)\s*(=|!=|<|>|<=|>=|LIKE|NOT LIKE|IS NULL|IS NOT NULL)\s*(?:(['"])(.*?)\4|(-?\d+))/g;

  const sql = whereStr.replace(triplet, (_, alias, col, op, _q, strVal, numVal) => {
    if (!allowedAliases.has(alias)) {
      throw new Error(`Unknown alias in WHERE: "${alias}"`);
    }
    const safeCol = sanitizeColumn(col);
    if (op === 'IS NULL' || op === 'IS NOT NULL') {
      return `${alias}.${safeCol} ${op}`;
    }
    if (strVal !== undefined) params.push(strVal);
    else params.push(parseInt(numVal, 10));
    return `${alias}.${safeCol} ${op} ?`;
  });

  return { sql, params };
}

function sanitizeColumn(col: string): string {
  // Whitelist of allowed columns (prevent SQL injection)
  const allowed = new Set([
    'id', 'name', 'kind', 'file_path', 'start_line', 'end_line',
    'is_exported', 'parent_id', 'parameter_count', 'return_type',
    'is_async', 'content', 'indexed_at',
  ]);
  if (!allowed.has(col)) {
    throw new Error(`Column "${col}" not allowed. Available: ${[...allowed].join(', ')}`);
  }
  return col;
}

/**
 * Describe the query schema for help output.
 */
export function graphQuerySchema(): string {
  return `
CODE GRAPH QUERY LANGUAGE

Pattern:
  MATCH (alias:label)[-[:rel_type]->(alias2:label2)]
  [WHERE conditions]
  RETURN columns
  [LIMIT n]

Node labels (kind):
  function, method, class, interface, variable, type_alias, route

Relationship types:
  calls, imports, extends, implements, has_method, has_property,
  member_of, entry_point_of, method_overrides, method_implements, handles_route

Columns:
  id, name, kind, file_path, start_line, end_line,
  is_exported, parent_id, parameter_count, return_type, is_async, content

Examples:
  MATCH (a:class)-[:extends]->(b:class) WHERE b.name = "Base" RETURN a.name
  MATCH (m:method)-[:calls]->(t:function) WHERE m.name = "handleRequest" RETURN t.name, t.file_path
  MATCH (f:function) WHERE f.is_exported = 1 RETURN f.name LIMIT 10
`.trim();
}
