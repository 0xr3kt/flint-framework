/**
 * Enhanced type environment — scope-aware variable→type tracking.
 *
 * Tiers:
 *   - Tier 0: Explicit annotations (type hints, JSDoc)
 *   - Tier 1: Constructor inference (new Foo() → type is Foo)
 *   - Tier 2: Assignment chain propagation (const b = a → b has type of a)
 *
 * Features:
 *   - Scope-aware tracking (function-local vs file-level)
 *   - Constructor type map with scope keys
 *   - this/self/super resolution to enclosing class
 *   - Smart-cast narrowing (position-indexed pattern overrides)
 *     for Kotlin `when`, Java `switch`, `if (x instanceof T)`, null checks
 */

export const FILE_SCOPE = '';

export interface TypeEnvironment {
  lookup(varName: string, scope?: string, byteOffset?: number): string | null;
  entries(): Map<string, string>;
  constructorMap(): Map<string, Map<string, string>>;
  /** Add a pattern override for smart-cast narrowing */
  addOverride(scope: string, varName: string, typeName: string, start: number, end: number): void;
  /** Get all pattern overrides (for debugging) */
  overrides(): Map<string, Map<string, PatternOverride[]>>;
}

interface ScopeEntry {
  typeName: string;
  tier: number;
}

/**
 * A pattern override represents a type narrowing that applies only within a specific
 * byte range of source code. Examples:
 *   - Kotlin: `when (x) { is Foo -> x.fooMethod() }` — x is Foo only in that branch
 *   - Java: `if (x instanceof Foo) { x.fooMethod(); }` — x is Foo inside the block
 *   - TypeScript: `if (typeof x === 'string') { x.toUpperCase(); }` — x is string here
 *   - Null check: `if (x != null) { x.method(); }` — x is non-null here
 */
export interface PatternOverride {
  typeName: string;
  start: number;   // byte offset of narrowing region start
  end: number;     // byte offset of narrowing region end
  reason?: string; // 'instanceof', 'is-pattern', 'null-check', 'typeof'
}

/**
 * Build a scope-aware type environment from extracted type info.
 */
export function buildTypeEnv(
  flatEnv: Map<string, string>,
  symbols?: Array<{ name: string; startLine: number; endLine: number; kind: string; parentName: string | null }>,
): TypeEnvironment {
  const scopeMap = new Map<string, Map<string, ScopeEntry>>();
  const constructors = new Map<string, Map<string, string>>();
  const patternOverrides = new Map<string, Map<string, PatternOverride[]>>();

  // Initialize file scope
  const fileScope = new Map<string, ScopeEntry>();
  for (const [name, type] of flatEnv) {
    fileScope.set(name, { typeName: type, tier: type.match(/^[A-Z]/) ? 1 : 0 });
  }
  scopeMap.set(FILE_SCOPE, fileScope);

  // Build scope keys for function-local variables + this/self
  if (symbols) {
    for (const sym of symbols) {
      if (sym.kind === 'function' || sym.kind === 'method') {
        const scopeKey = `${sym.name}@${sym.startLine}`;
        if (!scopeMap.has(scopeKey)) {
          scopeMap.set(scopeKey, new Map());
        }
        if (sym.kind === 'method' && sym.parentName) {
          const scope = scopeMap.get(scopeKey)!;
          scope.set('this', { typeName: sym.parentName, tier: 0 });
          scope.set('self', { typeName: sym.parentName, tier: 0 });
        }
      }
    }
  }

  // Build constructor type map
  const fileConstructors = new Map<string, string>();
  for (const [name, type] of flatEnv) {
    if (type.match(/^[A-Z]/)) {
      fileConstructors.set(name, type);
    }
  }
  if (fileConstructors.size > 0) {
    constructors.set(FILE_SCOPE, fileConstructors);
  }

  return {
    lookup(varName: string, scope?: string, byteOffset?: number): string | null {
      // 1. Check pattern overrides first (smart-cast narrowing)
      if (scope !== undefined && byteOffset !== undefined) {
        const scopeOverrides = patternOverrides.get(scope);
        if (scopeOverrides) {
          const varOverrides = scopeOverrides.get(varName);
          if (varOverrides) {
            // Find most-specific override: narrowest range that contains byteOffset
            let best: PatternOverride | null = null;
            for (const ov of varOverrides) {
              if (byteOffset >= ov.start && byteOffset <= ov.end) {
                if (!best || (ov.end - ov.start) < (best.end - best.start)) {
                  best = ov;
                }
              }
            }
            if (best) return best.typeName;
          }
        }
      }

      // 2. Check function scope
      if (scope) {
        const funcScope = scopeMap.get(scope);
        if (funcScope) {
          const entry = funcScope.get(varName);
          if (entry) return entry.typeName;
        }
      }

      // 3. Fall back to file scope
      const entry = fileScope.get(varName);
      return entry?.typeName ?? null;
    },

    entries(): Map<string, string> {
      return flatEnv;
    },

    constructorMap(): Map<string, Map<string, string>> {
      return constructors;
    },

    addOverride(scope: string, varName: string, typeName: string, start: number, end: number): void {
      if (!patternOverrides.has(scope)) patternOverrides.set(scope, new Map());
      const scopeMap2 = patternOverrides.get(scope)!;
      if (!scopeMap2.has(varName)) scopeMap2.set(varName, []);
      scopeMap2.get(varName)!.push({ typeName, start, end });
    },

    overrides(): Map<string, Map<string, PatternOverride[]>> {
      return patternOverrides;
    },
  };
}

/**
 * Extract smart-cast pattern overrides from an AST.
 *
 * Detects:
 *   - Kotlin: `when (x) { is Foo -> ... }` and `if (x is Foo) { ... }`
 *   - Java/C#: `if (x instanceof Foo) { ... }`
 *   - TypeScript: `if (typeof x === 'string') { ... }` and `if (x instanceof Foo) { ... }`
 *   - Null checks: `if (x != null) { ... }`
 *   - Python: `if isinstance(x, Foo): ...`
 */
export function extractSmartCasts(
  tree: any,
  env: TypeEnvironment,
  getEnclosingScope: (node: any) => string,
): number {
  let count = 0;

  function walk(node: any): void {
    if (!node) return;
    const t = node.type;

    // Kotlin: is-pattern in when expression
    // (when_subject (...)) (when_entry (when_condition (is_expression ...)))
    if (t === 'when_entry') {
      const conditions = node.namedChildren?.filter((c: any) => c.type === 'when_condition') ?? [];
      for (const cond of conditions) {
        const isExpr = cond.namedChildren?.find((c: any) => c.type === 'is_expression');
        if (isExpr) {
          // TODO: extract subject variable + target type
          // For now, just count the detection site
          count++;
        }
      }
    }

    // if (x instanceof Foo) { ... } — Java/Kotlin/C#
    if (t === 'if_statement' || t === 'if_expression') {
      const condition = node.childForFieldName('condition') ?? node.namedChild(0);
      const consequence = node.childForFieldName('consequence') ?? node.childForFieldName('body');
      if (condition && consequence) {
        const instanceOf = findInstanceOf(condition);
        if (instanceOf) {
          const scope = getEnclosingScope(node);
          env.addOverride(
            scope,
            instanceOf.varName,
            instanceOf.typeName,
            consequence.startIndex,
            consequence.endIndex,
          );
          count++;
        }

        // Null check: if (x != null) { ... }
        const nullCheck = findNullCheck(condition);
        if (nullCheck && env.lookup(nullCheck.varName, getEnclosingScope(node))) {
          // Mark non-null by stripping ? from type (conceptually)
          const currentType = env.lookup(nullCheck.varName, getEnclosingScope(node));
          if (currentType?.endsWith('?')) {
            env.addOverride(
              getEnclosingScope(node),
              nullCheck.varName,
              currentType.slice(0, -1),
              consequence.startIndex,
              consequence.endIndex,
            );
            count++;
          }
        }
      }
    }

    // Python: if isinstance(x, Foo):
    if (t === 'if_statement') {
      const cond = node.childForFieldName('condition');
      const body = node.childForFieldName('consequence') ?? node.namedChildren?.find((c: any) => c.type === 'block');
      if (cond && body && cond.text?.startsWith('isinstance(')) {
        const match = cond.text.match(/isinstance\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)/);
        if (match) {
          env.addOverride(
            getEnclosingScope(node),
            match[1], match[2],
            body.startIndex, body.endIndex,
          );
          count++;
        }
      }
    }

    // Recurse
    for (let i = 0; i < (node.namedChildCount ?? 0); i++) {
      walk(node.namedChild(i));
    }
  }

  walk(tree.rootNode);
  return count;
}

function findInstanceOf(node: any): { varName: string; typeName: string } | null {
  if (!node) return null;
  const t = node.type;

  // Java/Kotlin: instanceof_expression, is_expression
  if (t === 'instanceof_expression' || t === 'is_expression') {
    // Left side is the variable, right side is the type
    const varNode = node.namedChild(0);
    const typeNode = node.namedChild(1);
    if (varNode?.type === 'identifier' && typeNode) {
      return { varName: varNode.text, typeName: typeNode.text };
    }
  }

  // TypeScript: binary_expression with instanceof
  if (t === 'binary_expression') {
    const op = node.childForFieldName('operator');
    if (op?.text === 'instanceof') {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      if (left?.type === 'identifier' && right) {
        return { varName: left.text, typeName: right.text };
      }
    }
  }

  // Recurse for nested expressions (e.g., parenthesized)
  for (let i = 0; i < (node.namedChildCount ?? 0); i++) {
    const result = findInstanceOf(node.namedChild(i));
    if (result) return result;
  }
  return null;
}

function findNullCheck(node: any): { varName: string } | null {
  if (!node) return null;
  const t = node.type;

  if (t === 'binary_expression') {
    const op = node.childForFieldName('operator');
    if (op?.text === '!=' || op?.text === '!==') {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      const varNode = left?.type === 'identifier' ? left : right?.type === 'identifier' ? right : null;
      const nullNode = left?.text === 'null' || left?.text === 'undefined' ? left :
                       right?.text === 'null' || right?.text === 'undefined' ? right : null;
      if (varNode && nullNode) return { varName: varNode.text };
    }
  }

  // Recurse
  for (let i = 0; i < (node.namedChildCount ?? 0); i++) {
    const result = findNullCheck(node.namedChild(i));
    if (result) return result;
  }
  return null;
}

/**
 * Resolve 'this', 'self', or 'super' to the enclosing class type.
 */
export function resolveThisType(
  receiverName: string,
  enclosingClassName: string | null,
): string | null {
  if (!enclosingClassName) return null;
  const lower = receiverName.toLowerCase();
  if (lower === 'this' || lower === 'self' || lower === 'cls') {
    return enclosingClassName;
  }
  return null;
}

/**
 * Merge type environments from multiple files for cross-file resolution.
 */
export function mergeTypeEnvs(
  envs: Array<{ filePath: string; env: TypeEnvironment }>,
): Map<string, Map<string, string>> {
  const merged = new Map<string, Map<string, string>>();
  for (const { filePath, env } of envs) {
    const fileEntries = new Map<string, string>();
    for (const [name, type] of env.entries()) {
      fileEntries.set(name, type);
    }
    if (fileEntries.size > 0) {
      merged.set(filePath, fileEntries);
    }
  }
  return merged;
}
