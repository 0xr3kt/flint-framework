import type { Extractor } from './base.js';
import type { ExtractedSymbol, ExtractedImport, ExtractedCall, ExtractionResult, NamedBinding, ParamInfo, CallForm, SymbolKind } from '../types.js';

// ── AST helpers ────────────────────────────────────────────────────────────

function walk(node: any, cb: (n: any) => void): void {
  cb(node);
  for (let i = 0; i < node.namedChildCount; i++) walk(node.namedChild(i), cb);
}

function hasExportAncestor(node: any): boolean {
  let p = node.parent;
  while (p) {
    if (p.type === 'export_statement') return true;
    if (p.type === 'program') break;
    p = p.parent;
  }
  return false;
}

function extractParams(paramsNode: any): ParamInfo[] {
  if (!paramsNode) return [];
  const params: ParamInfo[] = [];
  for (let i = 0; i < paramsNode.namedChildCount; i++) {
    const param = paramsNode.namedChild(i);
    const t = param.type;
    if (t === 'required_parameter' || t === 'optional_parameter' || t === 'rest_parameter') {
      const nameNode = param.childForFieldName('pattern') ?? param.childForFieldName('name');
      const typeNode = param.childForFieldName('type');
      params.push({
        name: nameNode?.text ?? param.text,
        type: typeNode?.namedChild(0)?.text ?? null,
        isOptional: t === 'optional_parameter', isRest: t === 'rest_parameter',
      });
    } else if (t === 'identifier') {
      params.push({ name: param.text, type: null, isOptional: false, isRest: false });
    }
  }
  return params;
}

function getReturnType(node: any): string | null {
  const rt = node.childForFieldName('return_type');
  if (rt) return rt.namedChild(0)?.text ?? rt.text;
  return null;
}

function getTypeAnno(node: any): string | null {
  const t = node.childForFieldName('type');
  if (t) return t.namedChild(0)?.text ?? t.text;
  return null;
}

function getContent(node: any, maxLen = 500): string | null {
  const text = node.text as string;
  return text.length <= maxLen ? text : text.slice(0, maxLen) + '...';
}

function findParentName(node: any, types: string[]): string | null {
  let p = node.parent;
  while (p) {
    if (types.includes(p.type)) return p.childForFieldName('name')?.text ?? null;
    if (p.type === 'program') break;
    p = p.parent;
  }
  return null;
}

function isInsideClass(node: any): boolean {
  let p = node.parent;
  while (p) {
    if (p.type === 'class_body') return true;
    if (p.type === 'program') break;
    p = p.parent;
  }
  return false;
}

function stringLiteralValue(node: any): string | null {
  if (!node || (node.type !== 'string' && node.type !== 'template_string')) return null;
  const text = node.text as string;
  if (text.length < 2 || text.includes('${')) return null;
  return text.slice(1, -1);
}

function callableName(node: any): string | null {
  if (!node) return null;
  if (node.type === 'identifier') return node.text;
  if (node.type === 'member_expression') {
    const object = node.childForFieldName('object');
    const property = node.childForFieldName('property');
    const objectName = callableName(object) ?? object?.text;
    return objectName && property ? `${objectName}.${property.text}` : null;
  }
  if (node.type === 'call_expression') {
    return callableName(node.childForFieldName('function'));
  }
  return null;
}

// ── MAIN EXTRACTOR ─────────────────────────────────────────────────────────

export const typescriptExtractor: Extractor = {
  extract(tree: any, filePath: string, content: string): ExtractionResult {
    const symbols: ExtractedSymbol[] = [];
    const imports: ExtractedImport[] = [];
    const calls: ExtractedCall[] = [];
    const typeEnv = new Map<string, string>();
    const seen = new Set<number>(); // track by startIndex to avoid dupes

    function addSymbol(s: ExtractedSymbol, node: any) {
      const key = node.startIndex;
      if (seen.has(key)) return;
      seen.add(key);
      symbols.push(s);
    }

    const root = tree.rootNode;

    walk(root, (node: any) => {
      const type = node.type;

      // ════════════════════════════════════════════════════════════════════
      // FUNCTIONS — all declaration patterns
      // ════════════════════════════════════════════════════════════════════

      // function foo() {} / async function foo() {} / function* foo() {}
      if (type === 'function_declaration' || type === 'generator_function_declaration') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name, kind: 'function',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: hasExportAncestor(node),
          parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
          params: extractParams(node.childForFieldName('parameters')),
          returnType: getReturnType(node),
          isAsync: node.text.startsWith('async'), content: getContent(node),
        }, node);
      }

      // function_signature (TS overload signatures)
      if (type === 'function_signature') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name, kind: 'function',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: hasExportAncestor(node), parentName: null,
          params: extractParams(node.childForFieldName('parameters')),
          returnType: getReturnType(node), isAsync: false, content: getContent(node, 200),
        }, node);
      }

      // const foo = () => {} / const foo = function() {}
      if (type === 'variable_declarator') {
        const nameNode = node.childForFieldName('name');
        const valueNode = node.childForFieldName('value');
        if (nameNode && valueNode) {
          const vt = valueNode.type;
          if (vt === 'arrow_function' || vt === 'function_expression' || vt === 'function') {
            const parent = node.parent; // lexical_declaration or variable_declaration
            addSymbol({
              name: nameNode.text,
              kind: isInsideClass(node) ? 'method' : 'function',
              startLine: (parent ?? node).startPosition.row + 1,
              endLine: (parent ?? node).endPosition.row + 1,
              isExported: hasExportAncestor(node),
              parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
              params: extractParams(valueNode.childForFieldName('parameters')),
              returnType: getReturnType(valueNode),
              isAsync: valueNode.text.startsWith('async'),
              content: getContent(parent ?? node),
            }, node);
          }

          // Class expression: const Foo = class { ... }
          if (vt === 'class') {
            addSymbol({
              name: nameNode.text, kind: 'class',
              startLine: (node.parent ?? node).startPosition.row + 1,
              endLine: (node.parent ?? node).endPosition.row + 1,
              isExported: hasExportAncestor(node), parentName: null,
              params: [], returnType: null, isAsync: false, content: null,
            }, node);
          }

          // Type inference: const x = new User()
          if (vt === 'new_expression') {
            const cn = valueNode.childForFieldName('constructor')?.text;
            if (cn) typeEnv.set(nameNode.text, cn);
          }

          // Type annotation: const x: User = ...
          const ta = node.childForFieldName('type');
          if (ta) {
            const tn = ta.namedChild(0)?.text;
            if (tn) typeEnv.set(nameNode.text, tn);
          }
        }
      }

      // ════════════════════════════════════════════════════════════════════
      // CLASSES
      // ════════════════════════════════════════════════════════════════════

      if (type === 'class_declaration' || type === 'abstract_class_declaration') {
        const name = node.childForFieldName('name')?.text;
        if (name) {
          addSymbol({
            name, kind: 'class',
            startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
            isExported: hasExportAncestor(node), parentName: null,
            params: [], returnType: null, isAsync: false, content: null,
          }, node);
          // Extract extends/implements as calls so resolver creates edges
          for (let ci = 0; ci < node.namedChildCount; ci++) {
            const child = node.namedChild(ci);
            if (child?.type === 'class_heritage') {
              for (let hi = 0; hi < child.namedChildCount; hi++) {
                const clause = child.namedChild(hi);
                if (clause?.type === 'extends_clause') {
                  const val = clause.namedChild(0);
                  if (val) calls.push({ calledName: val.text, callForm: 'constructor', receiverName: null, receiverType: null, line: clause.startPosition.row + 1, argCount: 0 });
                }
                if (clause?.type === 'implements_clause') {
                  for (let ii = 0; ii < clause.namedChildCount; ii++) {
                    const impl = clause.namedChild(ii);
                    if (impl) calls.push({ calledName: impl.text, callForm: 'constructor', receiverName: null, receiverType: null, line: clause.startPosition.row + 1, argCount: 0 });
                  }
                }
              }
            }
          }
        }
      }

      // ════════════════════════════════════════════════════════════════════
      // METHODS — class methods, interface methods, abstract methods, object methods
      // ════════════════════════════════════════════════════════════════════

      if (type === 'method_definition') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name,
          kind: node.parent?.type === 'class_body' ? 'method' : 'function',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: false,
          parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
          params: extractParams(node.childForFieldName('parameters')),
          returnType: getReturnType(node),
          isAsync: node.text.trimStart().startsWith('async'),
          content: getContent(node),
        }, node);
      }

      // method_signature (interface methods — counted as Function)
      if (type === 'method_signature') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name, kind: 'function',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: false,
          parentName: findParentName(node, ['interface_declaration', 'class_declaration', 'abstract_class_declaration']),
          params: extractParams(node.childForFieldName('parameters')),
          returnType: getReturnType(node), isAsync: false, content: getContent(node, 200),
        }, node);
      }

      // abstract_method_signature
      if (type === 'abstract_method_signature') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name, kind: 'method',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: false,
          parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
          params: extractParams(node.childForFieldName('parameters')),
          returnType: getReturnType(node), isAsync: false, content: getContent(node, 200),
        }, node);
      }

      // ════════════════════════════════════════════════════════════════════
      // PROPERTIES — class fields, interface fields, constructor params, object pairs
      // ════════════════════════════════════════════════════════════════════

      // Class fields: public name: string / #private: number / readonly id
      if (type === 'public_field_definition' || type === 'property_definition') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const valueNode = node.childForFieldName('value');
          // Arrow function field = method: handleClick = () => {}
          if (valueNode && (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression')) {
            addSymbol({
              name: nameNode.text, kind: 'method',
              startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
              isExported: false,
              parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
              params: extractParams(valueNode.childForFieldName('parameters')),
              returnType: getReturnType(valueNode),
              isAsync: valueNode.text.startsWith('async'), content: getContent(node),
            }, node);
          } else {
            // Regular property
            addSymbol({
              name: nameNode.text, kind: 'variable',
              startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
              isExported: false,
              parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
              params: [], returnType: getTypeAnno(node), isAsync: false,
              content: getContent(node, 200),
            }, node);
          }
        }
      }

      // Interface/type properties: property_signature
      if (type === 'property_signature') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name, kind: 'variable',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: false,
          parentName: findParentName(node, ['interface_declaration', 'type_alias_declaration']),
          params: [], returnType: getTypeAnno(node), isAsync: false,
          content: getContent(node, 200),
        }, node);
      }

      // Constructor parameter properties: constructor(public name: string)
      if (type === 'required_parameter') {
        let hasModifier = false;
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === 'accessibility_modifier' || c?.type === 'readonly') { hasModifier = true; break; }
        }
        if (hasModifier) {
          const nameNode = node.childForFieldName('pattern') ?? node.childForFieldName('name');
          if (nameNode) addSymbol({
            name: nameNode.text, kind: 'variable',
            startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
            isExported: false,
            parentName: findParentName(node, ['class_declaration', 'abstract_class_declaration']),
            params: [], returnType: getTypeAnno(node), isAsync: false,
            content: getContent(node, 100),
          }, node);
        }
      }

      // Object literal method: { method() {} }
      // Already caught by method_definition above

      // Object pair with function value: { key: () => {} }
      if (type === 'pair') {
        const key = node.childForFieldName('key');
        const val = node.childForFieldName('value');
        if (key && val && (val.type === 'arrow_function' || val.type === 'function_expression' || val.type === 'function')) {
          addSymbol({
            name: key.text, kind: 'function',
            startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
            isExported: hasExportAncestor(node), parentName: null,
            params: extractParams(val.childForFieldName('parameters')),
            returnType: getReturnType(val),
            isAsync: val.text.startsWith('async'), content: getContent(node),
          }, node);
        }
      }

      // ════════════════════════════════════════════════════════════════════
      // ENUMS
      // ════════════════════════════════════════════════════════════════════

      if (type === 'enum_declaration') {
        const name = node.childForFieldName('name')?.text;
        if (name) {
          addSymbol({
            name, kind: 'class',
            startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
            isExported: hasExportAncestor(node), parentName: null,
            params: [], returnType: null, isAsync: false, content: getContent(node, 300),
          }, node);
          const body = node.childForFieldName('body');
          if (body) for (let j = 0; j < body.namedChildCount; j++) {
            const m = body.namedChild(j);
            const mn = m.type === 'enum_assignment' ? m.childForFieldName('name')?.text : m.type === 'property_identifier' ? m.text : null;
            if (mn) addSymbol({
              name: mn, kind: 'variable',
              startLine: m.startPosition.row + 1, endLine: m.endPosition.row + 1,
              isExported: false, parentName: name,
              params: [], returnType: null, isAsync: false, content: getContent(m, 100),
            }, m);
          }
        }
      }

      // ════════════════════════════════════════════════════════════════════
      // INTERFACES
      // ════════════════════════════════════════════════════════════════════

      if (type === 'interface_declaration') {
        const name = node.childForFieldName('name')?.text;
        if (name) addSymbol({
          name, kind: 'interface',
          startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
          isExported: hasExportAncestor(node), parentName: null,
          params: [], returnType: null, isAsync: false, content: null,
        }, node);
        // properties extracted by property_signature handler above via walk
      }

      // ════════════════════════════════════════════════════════════════════
      // TYPE ALIASES
      // ════════════════════════════════════════════════════════════════════

      if (type === 'type_alias_declaration') {
        const name = node.childForFieldName('name')?.text;
        if (name) {
          const valueNode = node.childForFieldName('value');
          // Object type aliases are structurally interfaces: type Foo = { bar: string }
          const isObjectType = valueNode?.type === 'object_type';
          addSymbol({
            name, kind: isObjectType ? 'interface' : 'type_alias',
            startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
            isExported: hasExportAncestor(node), parentName: null,
          params: [], returnType: null, isAsync: false, content: getContent(node, 200),
        }, node);
        }
      }

      // ════════════════════════════════════════════════════════════════════
      // DEFAULT EXPORTS
      // ════════════════════════════════════════════════════════════════════

      if (type === 'export_statement') {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          // export default function() {} / export default () => {}
          if ((child.type === 'function' || child.type === 'arrow_function' || child.type === 'function_expression') && !seen.has(child.startIndex)) {
            addSymbol({
              name: 'default', kind: 'function',
              startLine: child.startPosition.row + 1, endLine: child.endPosition.row + 1,
              isExported: true, parentName: null,
              params: extractParams(child.childForFieldName('parameters')),
              returnType: getReturnType(child),
              isAsync: child.text.startsWith('async'), content: getContent(child),
            }, child);
          }
          // export default class {}
          if (child.type === 'class' && !child.childForFieldName('name') && !seen.has(child.startIndex)) {
            addSymbol({
              name: 'default', kind: 'class',
              startLine: child.startPosition.row + 1, endLine: child.endPosition.row + 1,
              isExported: true, parentName: null,
              params: [], returnType: null, isAsync: false, content: null,
            }, child);
          }
        }
      }

      // ════════════════════════════════════════════════════════════════════
      // IMPORTS
      // ════════════════════════════════════════════════════════════════════

      if (type === 'import_statement') {
        const sourceNode = node.childForFieldName('source');
        if (!sourceNode) return;
        const rawPath = sourceNode.text.replace(/['"]/g, '');
        const bindings: NamedBinding[] = [];

        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child.type === 'import_clause') {
            for (let j = 0; j < child.namedChildCount; j++) {
              const part = child.namedChild(j);
              if (part.type === 'identifier') {
                bindings.push({ local: part.text, exported: 'default', isDefault: true });
              } else if (part.type === 'named_imports') {
                for (let k = 0; k < part.namedChildCount; k++) {
                  const spec = part.namedChild(k);
                  if (spec.type === 'import_specifier') {
                    const imported = spec.childForFieldName('name')?.text ?? spec.text;
                    const alias = spec.childForFieldName('alias')?.text;
                    bindings.push({ local: alias ?? imported, exported: imported, isDefault: false });
                  }
                }
              } else if (part.type === 'namespace_import') {
                const nsName = part.namedChild(0)?.text;
                if (nsName) {
                  imports.push({ rawPath, resolvedPath: null, namedBindings: [], isNamespace: true, namespaceName: nsName });
                  return;
                }
              }
            }
          }
        }
        imports.push({ rawPath, resolvedPath: null, namedBindings: bindings, isNamespace: false, namespaceName: null });
      }

      // ════════════════════════════════════════════════════════════════════
      // CALLS
      // ════════════════════════════════════════════════════════════════════

      if (type === 'call_expression') {
        const funcNode = node.childForFieldName('function');
        if (funcNode) {
          const argsNode = node.childForFieldName('arguments');
          const argCount = argsNode?.namedChildCount ?? 0;
          const line = node.startPosition.row + 1;
          const callee = callableName(funcNode);

          if (funcNode.type === 'import' && argsNode?.namedChildCount === 1) {
            const rawPath = stringLiteralValue(argsNode.namedChild(0));
            if (rawPath) {
              imports.push({
                rawPath,
                resolvedPath: null,
                namedBindings: [],
                isNamespace: false,
                namespaceName: null,
              });
            }
          }

          if (argsNode && callee) {
            const firstArg = argsNode.namedChild(0);
            const label = stringLiteralValue(firstArg);
            let callback: any = null;
            for (let index = 1; index < argsNode.namedChildCount; index++) {
              const candidate = argsNode.namedChild(index);
              if (
                candidate?.type === 'arrow_function'
                || candidate?.type === 'function_expression'
                || candidate?.type === 'function'
              ) {
                callback = candidate;
                break;
              }
            }

            if (label && callback && /^(?:it|test)(?:\.|$)/.test(callee)) {
              addSymbol({
                name: `test: ${label}`,
                kind: 'test',
                startLine: callback.startPosition.row + 1,
                endLine: callback.endPosition.row + 1,
                isExported: false,
                parentName: null,
                params: extractParams(callback.childForFieldName('parameters')),
                returnType: getReturnType(callback),
                isAsync: callback.text.trimStart().startsWith('async'),
                content: getContent(callback, 1000),
              }, callback);
            }

            const routeMatch = /^(?:app|router|server|fastify|api)\.(get|post|put|delete|patch|all|use)$/.exec(callee);
            if (label && callback && routeMatch) {
              addSymbol({
                name: `${routeMatch[1].toUpperCase()} ${label}`,
                kind: 'function',
                startLine: callback.startPosition.row + 1,
                endLine: callback.endPosition.row + 1,
                isExported: false,
                parentName: null,
                params: extractParams(callback.childForFieldName('parameters')),
                returnType: getReturnType(callback),
                isAsync: callback.text.trimStart().startsWith('async'),
                content: getContent(callback, 2000),
              }, callback);
            }
          }

          if (funcNode.type === 'member_expression') {
            const obj = funcNode.childForFieldName('object');
            const prop = funcNode.childForFieldName('property');
            if (prop) {
              const rn = (obj?.type === 'identifier' || obj?.type === 'this') ? obj.text : null;
              calls.push({ calledName: prop.text, callForm: 'member', receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount });
            }
          } else if (funcNode.type === 'identifier') {
            calls.push({ calledName: funcNode.text, callForm: 'free', receiverName: null, receiverType: null, line, argCount });
          }
        }
      }

      if (type === 'new_expression') {
        const cn = node.childForFieldName('constructor');
        if (cn) {
          const argsNode = node.childForFieldName('arguments');
          calls.push({ calledName: cn.text, callForm: 'constructor', receiverName: null, receiverType: null, line: node.startPosition.row + 1, argCount: argsNode?.namedChildCount ?? 0 });
        }
      }

      // Type env from parameters
      if (type === 'required_parameter' || type === 'optional_parameter') {
        const nameNode = node.childForFieldName('pattern') ?? node.childForFieldName('name');
        const typeNode = node.childForFieldName('type');
        if (nameNode && typeNode) {
          const tn = typeNode.namedChild(0)?.text;
          if (tn) typeEnv.set(nameNode.text, tn);
        }
      }
    });

    return { symbols, imports, calls, typeEnv };
  },
};
