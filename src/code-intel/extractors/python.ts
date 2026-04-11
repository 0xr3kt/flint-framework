import type { Extractor } from './base.js';
import type { ExtractedSymbol, ExtractedImport, ExtractedCall, ExtractionResult, NamedBinding, ParamInfo } from '../types.js';

function walk(node: any, cb: (n: any) => void): void {
  cb(node);
  for (let i = 0; i < node.namedChildCount; i++) walk(node.namedChild(i), cb);
}

function getContent(node: any, maxLen = 500): string | null {
  const text = node.text as string;
  return text.length <= maxLen ? text : text.slice(0, maxLen) + '...';
}

function extractPyParams(node: any): ParamInfo[] {
  const paramsNode = node.childForFieldName('parameters');
  if (!paramsNode) return [];
  const params: ParamInfo[] = [];
  for (let i = 0; i < paramsNode.namedChildCount; i++) {
    const p = paramsNode.namedChild(i);
    const t = p.type;
    // Skip self/cls
    if (t === 'identifier' && (p.text === 'self' || p.text === 'cls') && i === 0) continue;
    if (t === 'identifier') {
      params.push({ name: p.text, type: null, isOptional: false, isRest: false });
    } else if (t === 'typed_parameter') {
      const name = p.childForFieldName('name')?.text ?? p.namedChild(0)?.text;
      const type = p.childForFieldName('type')?.text ?? null;
      params.push({ name: name ?? p.text, type, isOptional: false, isRest: false });
    } else if (t === 'default_parameter' || t === 'typed_default_parameter') {
      const name = p.childForFieldName('name')?.text ?? p.namedChild(0)?.text;
      const type = p.childForFieldName('type')?.text ?? null;
      params.push({ name: name ?? p.text, type, isOptional: true, isRest: false });
    } else if (t === 'list_splat_pattern' || t === 'dictionary_splat_pattern') {
      const inner = p.namedChild(0);
      params.push({ name: inner?.text ?? p.text, type: null, isOptional: false, isRest: true });
    }
  }
  return params;
}

function getReturnType(node: any): string | null {
  const rt = node.childForFieldName('return_type');
  return rt?.text ?? null;
}

function findParentClass(node: any): string | null {
  let p = node.parent;
  while (p) {
    if (p.type === 'class_definition') return p.childForFieldName('name')?.text ?? null;
    if (p.type === 'module') break;
    p = p.parent;
  }
  return null;
}

function getDecorators(node: any): string[] {
  const decorators: string[] = [];
  let prev = node.previousNamedSibling;
  while (prev && prev.type === 'decorator') {
    decorators.unshift(prev.text);
    prev = prev.previousNamedSibling;
  }
  // Also check if parent is decorated_definition
  if (node.parent?.type === 'decorated_definition') {
    for (let i = 0; i < node.parent.namedChildCount; i++) {
      const c = node.parent.namedChild(i);
      if (c.type === 'decorator') decorators.push(c.text);
    }
  }
  return decorators;
}

export const pythonExtractor: Extractor = {
  extract(tree: any, filePath: string, _content: string): ExtractionResult {
    const symbols: ExtractedSymbol[] = [];
    const imports: ExtractedImport[] = [];
    const calls: ExtractedCall[] = [];
    const typeEnv = new Map<string, string>();
    const seen = new Set<number>();

    function addSymbol(s: ExtractedSymbol, node: any) {
      if (seen.has(node.startIndex)) return;
      seen.add(node.startIndex);
      symbols.push(s);
    }

    walk(tree.rootNode, (node: any) => {
      const type = node.type;

      // ── Functions ──
      if (type === 'function_definition') {
        const name = node.childForFieldName('name')?.text;
        if (name) {
          const parentClass = findParentClass(node);
          // All Python defs classified as Function, not Method
          const isMethod = false;
          const decorators = getDecorators(node);
          const isAsync = node.text.trimStart().startsWith('async');
          addSymbol({
            name,
            kind: isMethod ? 'method' : 'function',
            startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
            isExported: !name.startsWith('_'),
            parentName: parentClass,
            params: extractPyParams(node),
            returnType: getReturnType(node),
            isAsync,
            content: getContent(node),
          }, node);
        }
      }

      // ── Classes ──
      if (type === 'class_definition') {
        const name = node.childForFieldName('name')?.text;
        if (name) {
          addSymbol({
            name, kind: 'class',
            startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
            isExported: !name.startsWith('_'),
            parentName: findParentClass(node),
            params: [], returnType: null, isAsync: false,
            content: null,
          }, node);

          // Extract base classes as calls (extends edges)
          const superclasses = node.childForFieldName('superclasses');
          if (superclasses) {
            for (let si = 0; si < superclasses.namedChildCount; si++) {
              const base = superclasses.namedChild(si);
              if (base?.type === 'identifier' || base?.type === 'attribute') {
                calls.push({ calledName: base.text, callForm: 'constructor', receiverName: null, receiverType: null, line: base.startPosition.row + 1, argCount: 0 });
              }
            }
          }

          // Extract class attributes from __init__ assignments: self.name = ...
          const body = node.childForFieldName('body');
          if (body) {
            walk(body, (n: any) => {
              if (n.type === 'expression_statement') {
                const expr = n.namedChild(0);
                if (expr?.type === 'assignment') {
                  const left = expr.childForFieldName('left');
                  if (left?.type === 'attribute' && left.childForFieldName('object')?.text === 'self') {
                    const attrName = left.childForFieldName('attribute')?.text;
                    if (attrName && !seen.has(n.startIndex)) {
                      seen.add(n.startIndex);
                      symbols.push({
                        name: attrName, kind: 'variable',
                        startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1,
                        isExported: !attrName.startsWith('_'),
                        parentName: name,
                        params: [], returnType: null, isAsync: false,
                        content: getContent(n, 100),
                      });
                    }
                  }
                }
              }
              // Typed class variables: name: str = "default"
              if (n.type === 'type' && n.parent?.type === 'expression_statement') {
                // type node is annotation
              }
            });
          }
        }
      }

      // ── Imports ──
      if (type === 'import_statement') {
        // import foo / import foo.bar
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child.type === 'dotted_name') {
            imports.push({
              rawPath: child.text, resolvedPath: null,
              namedBindings: [{ local: child.text.split('.').pop()!, exported: child.text, isDefault: false }],
              isNamespace: false, namespaceName: null,
            });
          } else if (child.type === 'aliased_import') {
            const name = child.childForFieldName('name')?.text;
            const alias = child.childForFieldName('alias')?.text;
            if (name) imports.push({
              rawPath: name, resolvedPath: null,
              namedBindings: [{ local: alias ?? name, exported: name, isDefault: false }],
              isNamespace: false, namespaceName: null,
            });
          }
        }
      }

      if (type === 'import_from_statement') {
        const module = node.childForFieldName('module_name')?.text;
        if (module) {
          const bindings: NamedBinding[] = [];
          for (let i = 0; i < node.namedChildCount; i++) {
            const child = node.namedChild(i);
            if (child.type === 'dotted_name' && child !== node.childForFieldName('module_name')) {
              bindings.push({ local: child.text, exported: child.text, isDefault: false });
            } else if (child.type === 'aliased_import') {
              const name = child.childForFieldName('name')?.text;
              const alias = child.childForFieldName('alias')?.text;
              if (name) bindings.push({ local: alias ?? name, exported: name, isDefault: false });
            }
          }
          imports.push({ rawPath: module, resolvedPath: null, namedBindings: bindings, isNamespace: false, namespaceName: null });
        }
      }

      // ── Variable assignments that are class-like: TypedDict, NamedTuple ──
      if (type === 'assignment') {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        if (left?.type === 'identifier' && right?.type === 'call') {
          const func = right.childForFieldName('function');
          const fname = func?.text;
          if (fname === 'TypedDict' || fname === 'NamedTuple' || fname === 'NewType' || fname === 'type') {
            addSymbol({
              name: left.text, kind: 'class',
              startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
              isExported: !left.text.startsWith('_'), parentName: null,
              params: [], returnType: null, isAsync: false, content: getContent(node, 200),
            }, node);
          }
        }
      }

      // ── Calls ──
      if (type === 'call') {
        const func = node.childForFieldName('function');
        if (func) {
          const args = node.childForFieldName('arguments');
          const argCount = args?.namedChildCount ?? 0;
          const line = node.startPosition.row + 1;

          if (func.type === 'attribute') {
            const obj = func.childForFieldName('object');
            const attr = func.childForFieldName('attribute');
            if (attr) {
              const rn = obj?.type === 'identifier' ? obj.text : null;
              calls.push({ calledName: attr.text, callForm: 'member', receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount });
            }
          } else if (func.type === 'identifier') {
            calls.push({ calledName: func.text, callForm: 'free', receiverName: null, receiverType: null, line, argCount });
          }
        }
      }
    });

    return { symbols, imports, calls, typeEnv };
  },
};
