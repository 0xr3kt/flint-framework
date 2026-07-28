/**
 * Config-driven multi-language extractor.
 * Handles Go, Rust, Java, Kotlin, C#, Ruby, PHP, Swift, C, C++, Dart
 * by mapping AST node types to extraction logic per language.
 */
import type { Extractor } from './base.js';
import type {
  ExtractedSymbol, ExtractedImport, ExtractedCall, ExtractionResult,
  NamedBinding, ParamInfo, SymbolKind,
} from '../types.js';

// ── AST helpers ─────────────────────────────────────────────────────────────

function walk(node: any, cb: (n: any) => void): void {
  cb(node);
  for (let i = 0; i < node.namedChildCount; i++) walk(node.namedChild(i), cb);
}

function getContent(node: any, maxLen = 500): string | null {
  const text = node.text as string;
  return text.length <= maxLen ? text : text.slice(0, maxLen) + '...';
}

function childText(node: any, field: string): string | null {
  return node.childForFieldName(field)?.text ?? null;
}

function findAncestor(node: any, types: Set<string>): any | null {
  let p = node.parent;
  while (p) {
    if (types.has(p.type)) return p;
    p = p.parent;
  }
  return null;
}

function countNamedChildren(node: any): number {
  return node?.namedChildCount ?? 0;
}

// ── Language configs ────────────────────────────────────────────────────────

interface LangConfig {
  /** AST types for standalone function declarations */
  functionTypes: string[];
  /** AST types for class/struct/enum declarations */
  classTypes: string[];
  /** AST types for interface/trait/protocol declarations */
  interfaceTypes: string[];
  /** AST types for method declarations (inside class bodies) */
  methodTypes: string[];
  /** AST types for field/property declarations */
  propertyTypes: string[];
  /** AST types for import statements */
  importTypes: string[];
  /** AST types for call expressions */
  callTypes: string[];
  /** AST types considered class body containers */
  classBodyTypes: string[];
  /** AST types for constructor declarations */
  constructorTypes: string[];
  /** Field name for node name (usually 'name') */
  nameField: string;
  /** How to get params from a function node */
  paramsField: string;
  /** How to extract function name */
  extractName: (node: any) => string | null;
  /** How to detect exports */
  isExported: (node: any, name: string) => boolean;
  /** Extract parameters */
  extractParams: (node: any) => ParamInfo[];
  /** Extract return type */
  extractReturnType: (node: any) => string | null;
  /** Extract imports from import node */
  extractImport: (node: any) => ExtractedImport[];
  /** Extract calls from call node */
  extractCall: (node: any, typeEnv: Map<string, string>) => ExtractedCall | null;
  /** Extract heritage (extends/implements) from class node */
  extractHeritage?: (node: any) => ExtractedCall[];
  /** Extract type environment entries from variable declarations */
  extractTypeEnv?: (node: any, typeEnv: Map<string, string>) => void;
  /** Detect async */
  isAsync: (node: any) => boolean;
  /** Find parent class name */
  findParentClass: (node: any) => string | null;
}

// ── Helper: generic param extraction ────────────────────────────────────────

function extractGenericParams(paramsNode: any, skipSelf = false): ParamInfo[] {
  if (!paramsNode) return [];
  const params: ParamInfo[] = [];
  for (let i = 0; i < paramsNode.namedChildCount; i++) {
    const p = paramsNode.namedChild(i);
    // Skip self/cls/this
    if (skipSelf && i === 0) {
      const txt = p.text?.trim();
      if (txt === 'self' || txt === 'cls' || txt === '&self' || txt === '&mut self' || txt === 'this') continue;
    }
    const name = childText(p, 'name') ?? childText(p, 'pattern') ?? p.namedChild(0)?.text ?? p.text;
    const type = childText(p, 'type') ?? null;
    params.push({ name: name ?? '?', type, isOptional: false, isRest: false });
  }
  return params;
}

function genericFindParentClass(node: any, classBodyTypes: Set<string>, classTypes: Set<string>): string | null {
  let p = node.parent;
  while (p) {
    if (classBodyTypes.has(p.type)) {
      const classNode = p.parent;
      if (classNode && classTypes.has(classNode.type)) {
        return childText(classNode, 'name') ?? null;
      }
    }
    if (p.type === 'program' || p.type === 'source_file' || p.type === 'translation_unit') break;
    p = p.parent;
  }
  return null;
}

// ══════════════════════════════════════════════════════════════════════════════
// GO CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const goConfig: LangConfig = {
  functionTypes: ['function_declaration'],
  classTypes: ['type_declaration'],
  interfaceTypes: [],
  methodTypes: ['method_declaration'],
  propertyTypes: ['field_declaration'],
  importTypes: ['import_declaration'],
  callTypes: ['call_expression'],
  classBodyTypes: ['field_declaration_list'],
  constructorTypes: [],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    if (node.type === 'type_declaration') {
      // type Foo struct/interface — name is in type_spec child
      const spec = node.namedChild(0);
      if (spec?.type === 'type_spec') return childText(spec, 'name');
      return null;
    }
    if (node.type === 'method_declaration') {
      return childText(node, 'name') ?? node.childForFieldName('name')?.text ?? null;
    }
    return childText(node, 'name');
  },

  isExported(_node, name) {
    // Go exports via capitalization
    return name.length > 0 && name[0] === name[0].toUpperCase() && name[0] !== name[0].toLowerCase();
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    if (!params) return [];
    const result: ParamInfo[] = [];
    for (let i = 0; i < params.namedChildCount; i++) {
      const p = params.namedChild(i);
      if (p.type === 'parameter_declaration') {
        const name = p.namedChild(0)?.text ?? '?';
        const type = p.namedChild(1)?.text ?? null;
        result.push({ name, type, isOptional: false, isRest: p.text?.includes('...') ?? false });
      }
    }
    return result;
  },

  extractReturnType(node) {
    const result = node.childForFieldName('result');
    return result?.text ?? null;
  },

  extractImport(node) {
    const imports: ExtractedImport[] = [];
    walk(node, (n: any) => {
      if (n.type === 'import_spec') {
        const pathNode = n.childForFieldName('path');
        if (pathNode) {
          const rawPath = pathNode.text.replace(/"/g, '');
          const parts = rawPath.split('/');
          const pkgName = parts[parts.length - 1]!;
          const nameNode = n.childForFieldName('name');
          const alias = nameNode?.text;
          imports.push({
            rawPath, resolvedPath: null,
            namedBindings: [{ local: alias ?? pkgName, exported: pkgName, isDefault: false }],
            isNamespace: true, namespaceName: alias ?? pkgName,
          });
        }
      }
    });
    return imports;
  },

  extractCall(node, typeEnv) {
    const func = node.childForFieldName('function');
    if (!func) return null;
    const args = node.childForFieldName('arguments');
    const argCount = countNamedChildren(args);
    const line = node.startPosition.row + 1;

    if (func.type === 'selector_expression') {
      const obj = func.childForFieldName('operand');
      const method = func.childForFieldName('field');
      if (method) {
        const rn = obj?.type === 'identifier' ? obj.text : null;
        return { calledName: method.text, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
      }
    } else if (func.type === 'identifier') {
      return { calledName: func.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
    }
    return null;
  },

  extractHeritage(node) {
    // Go struct embedding = inheritance
    if (node.type !== 'type_declaration') return [];
    const calls: ExtractedCall[] = [];
    const spec = node.namedChild(0);
    if (!spec || spec.type !== 'type_spec') return [];
    const typeNode = spec.childForFieldName('type');
    if (!typeNode || typeNode.type !== 'struct_type') return [];
    const fields = typeNode.namedChild(0); // field_declaration_list
    if (!fields) return [];
    for (let i = 0; i < fields.namedChildCount; i++) {
      const field = fields.namedChild(i);
      if (field.type === 'field_declaration') {
        // Embedded field: no name, just type
        if (field.namedChildCount === 1 && field.namedChild(0).type === 'type_identifier') {
          calls.push({ calledName: field.namedChild(0).text, callForm: 'constructor', receiverName: null, receiverType: null, line: field.startPosition.row + 1, argCount: 0 });
        }
      }
    }
    return calls;
  },

  isAsync: () => false,

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['field_declaration_list']), new Set(['type_declaration']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// RUST CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const rustConfig: LangConfig = {
  functionTypes: ['function_item'],
  classTypes: ['struct_item', 'enum_item'],
  interfaceTypes: ['trait_item'],
  methodTypes: ['function_item'], // methods inside impl blocks
  propertyTypes: ['field_declaration'],
  importTypes: ['use_declaration'],
  callTypes: ['call_expression'],
  classBodyTypes: ['declaration_list', 'field_declaration_list'],
  constructorTypes: [],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    return childText(node, 'name');
  },

  isExported(node, _name) {
    // Rust: pub keyword
    let prev = node.previousSibling;
    if (prev?.type === 'visibility_modifier') return true;
    // Check first child for pub
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c?.type === 'visibility_modifier') return true;
      if (c?.isNamed) break;
    }
    return false;
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    if (!params) return [];
    const result: ParamInfo[] = [];
    for (let i = 0; i < params.namedChildCount; i++) {
      const p = params.namedChild(i);
      if (p.type === 'self_parameter') continue;
      if (p.type === 'parameter') {
        const name = childText(p, 'pattern') ?? p.namedChild(0)?.text ?? '?';
        const type = childText(p, 'type') ?? null;
        result.push({ name, type, isOptional: false, isRest: false });
      }
    }
    return result;
  },

  extractReturnType(node) {
    const rt = node.childForFieldName('return_type');
    return rt?.text ?? null;
  },

  extractImport(node) {
    const arg = node.childForFieldName('argument');
    if (!arg) return [];
    const rawPath = arg.text.replace(/;/g, '').trim();
    // Extract the last segment as the binding name
    const parts = rawPath.replace(/::/g, '/').split('/');
    const last = parts[parts.length - 1]!;

    // Handle use X::{a, b}
    if (last.includes('{')) {
      const bindings: NamedBinding[] = [];
      const match = rawPath.match(/\{([^}]+)\}/);
      if (match) {
        for (const item of match[1].split(',')) {
          const name = item.trim().split(' as ');
          bindings.push({ local: name[1]?.trim() ?? name[0].trim(), exported: name[0].trim(), isDefault: false });
        }
      }
      return [{ rawPath: rawPath.replace(/\s*\{[^}]+\}/, ''), resolvedPath: null, namedBindings: bindings, isNamespace: false, namespaceName: null }];
    }

    return [{
      rawPath, resolvedPath: null,
      namedBindings: [{ local: last, exported: last, isDefault: false }],
      isNamespace: false, namespaceName: null,
    }];
  },

  extractCall(node, typeEnv) {
    const func = node.childForFieldName('function');
    if (!func) return null;
    const args = node.childForFieldName('arguments');
    const argCount = countNamedChildren(args);
    const line = node.startPosition.row + 1;

    if (func.type === 'field_expression') {
      const obj = func.childForFieldName('value');
      const method = func.childForFieldName('field');
      if (method) {
        const rn = obj?.type === 'identifier' ? obj.text : null;
        return { calledName: method.text, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
      }
    } else if (func.type === 'identifier') {
      return { calledName: func.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
    } else if (func.type === 'scoped_identifier') {
      const name = func.childForFieldName('name');
      return name ? { calledName: name.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount } : null;
    }
    return null;
  },

  extractHeritage(node) {
    if (node.type !== 'impl_item' && node.type !== 'trait_item') return [];
    const calls: ExtractedCall[] = [];
    // impl Trait for Type
    if (node.type === 'impl_item') {
      const trait = node.childForFieldName('trait');
      if (trait) {
        calls.push({ calledName: trait.text, callForm: 'constructor', receiverName: null, receiverType: null, line: trait.startPosition.row + 1, argCount: 0 });
      }
    }
    return calls;
  },

  isAsync(node) {
    // Check for async keyword
    for (let i = 0; i < node.childCount; i++) {
      if (node.child(i)?.type === 'async') return true;
    }
    return node.text?.trimStart().startsWith('async') ?? false;
  },

  findParentClass(node) {
    // Rust: functions inside impl blocks
    let p = node.parent;
    while (p) {
      if (p.type === 'impl_item') {
        return childText(p, 'type') ?? null;
      }
      if (p.type === 'source_file') break;
      p = p.parent;
    }
    return null;
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// JAVA CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const javaConfig: LangConfig = {
  functionTypes: [],
  classTypes: ['class_declaration', 'enum_declaration', 'record_declaration'],
  interfaceTypes: ['interface_declaration', 'annotation_type_declaration'],
  methodTypes: ['method_declaration'],
  propertyTypes: ['field_declaration'],
  importTypes: ['import_declaration'],
  callTypes: ['method_invocation', 'object_creation_expression'],
  classBodyTypes: ['class_body', 'interface_body', 'enum_body'],
  constructorTypes: ['constructor_declaration'],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    return childText(node, 'name');
  },

  isExported(node, _name) {
    // Java: check for public modifier
    const mods = node.childForFieldName('modifiers');
    if (mods) {
      for (let i = 0; i < mods.childCount; i++) {
        if (mods.child(i)?.text === 'public') return true;
      }
    }
    // Top-level classes are implicitly package-visible (treat as exported)
    if (node.parent?.type === 'program') return true;
    return false;
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    return extractGenericParams(params);
  },

  extractReturnType(node) {
    const type = node.childForFieldName('type');
    return type?.text ?? null;
  },

  extractImport(node) {
    const path = node.namedChild(0)?.text;
    if (!path) return [];
    const parts = path.split('.');
    const last = parts[parts.length - 1]!;
    return [{
      rawPath: path, resolvedPath: null,
      namedBindings: last === '*' ? [] : [{ local: last, exported: last, isDefault: false }],
      isNamespace: last === '*', namespaceName: last === '*' ? parts[parts.length - 2] ?? null : null,
    }];
  },

  extractCall(node, typeEnv) {
    const line = node.startPosition.row + 1;
    if (node.type === 'object_creation_expression') {
      const type = node.childForFieldName('type');
      const args = node.childForFieldName('arguments');
      if (type) return { calledName: type.text, callForm: 'constructor' as const, receiverName: null, receiverType: null, line, argCount: countNamedChildren(args) };
      return null;
    }
    // method_invocation
    const name = node.childForFieldName('name');
    const obj = node.childForFieldName('object');
    const args = node.childForFieldName('arguments');
    const argCount = countNamedChildren(args);
    if (!name) return null;

    if (obj) {
      const rn = obj.type === 'identifier' ? obj.text : null;
      return { calledName: name.text, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
    }
    return { calledName: name.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    // extends
    const superclass = node.childForFieldName('superclass');
    if (superclass) {
      const name = superclass.namedChild(0)?.text ?? superclass.text;
      calls.push({ calledName: name, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
    }
    // implements
    const interfaces = node.childForFieldName('interfaces');
    if (interfaces) {
      for (let i = 0; i < interfaces.namedChildCount; i++) {
        const iface = interfaces.namedChild(i);
        if (iface) calls.push({ calledName: iface.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
      }
    }
    // super_interfaces (on interface_declaration)
    walk(node, (n: any) => {
      if (n.type === 'super_interfaces' || n.type === 'extends_interfaces') {
        for (let i = 0; i < n.namedChildCount; i++) {
          const t = n.namedChild(i);
          if (t?.type === 'type_list') {
            for (let j = 0; j < t.namedChildCount; j++) {
              const tt = t.namedChild(j);
              if (tt) calls.push({ calledName: tt.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
            }
          }
        }
      }
    });
    return calls;
  },

  isAsync: () => false,

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['class_body', 'interface_body', 'enum_body']), new Set(['class_declaration', 'interface_declaration', 'enum_declaration']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// KOTLIN CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const kotlinConfig: LangConfig = {
  functionTypes: ['function_declaration'],
  classTypes: ['class_declaration', 'object_declaration'],
  interfaceTypes: [],
  methodTypes: ['function_declaration'], // inside class_body
  propertyTypes: ['property_declaration'],
  importTypes: ['import_header'],
  callTypes: ['call_expression'],
  classBodyTypes: ['class_body'],
  constructorTypes: [],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    if (node.type === 'class_declaration') {
      // Kotlin uses type_identifier for class name
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c.type === 'type_identifier') return c.text;
      }
      return null;
    }
    if (node.type === 'object_declaration') {
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c.type === 'type_identifier') return c.text;
      }
      return null;
    }
    // function_declaration uses simple_identifier
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'simple_identifier') return c.text;
    }
    return childText(node, 'name');
  },

  isExported(_node, _name) {
    // Kotlin: everything is public by default unless private/internal/protected
    // Check for private/internal modifiers
    let n = _node;
    // Check modifiers
    const mods = n.childForFieldName('modifiers');
    if (mods) {
      const text = mods.text;
      if (text.includes('private') || text.includes('internal')) return false;
    }
    return true;
  },

  extractParams(node) {
    const params = node.childForFieldName('value_parameters') ?? node.childForFieldName('parameters');
    if (!params) return [];
    const result: ParamInfo[] = [];
    for (let i = 0; i < params.namedChildCount; i++) {
      const p = params.namedChild(i);
      if (p.type === 'parameter') {
        let name = '?';
        let type: string | null = null;
        for (let j = 0; j < p.namedChildCount; j++) {
          const c = p.namedChild(j);
          if (c.type === 'simple_identifier') name = c.text;
          else if (c.type === 'user_type' || c.type === 'nullable_type' || c.type === 'function_type') type = c.text;
        }
        result.push({ name, type, isOptional: false, isRest: false });
      }
    }
    return result;
  },

  extractReturnType(node) {
    const rt = node.childForFieldName('return_type');
    return rt?.text ?? null;
  },

  extractImport(node) {
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'identifier') {
        const rawPath = c.text;
        const parts = rawPath.split('.');
        const last = parts[parts.length - 1]!;
        return [{
          rawPath, resolvedPath: null,
          namedBindings: [{ local: last, exported: last, isDefault: false }],
          isNamespace: false, namespaceName: null,
        }];
      }
    }
    return [];
  },

  extractCall(node, typeEnv) {
    // Kotlin call_expression: simple_identifier followed by call_suffix
    // or navigation_expression.simple_identifier followed by call_suffix
    const line = node.startPosition.row + 1;
    const args = node.childForFieldName('arguments') ?? node.childForFieldName('value_arguments');
    const argCount = countNamedChildren(args);

    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'simple_identifier') {
        return { calledName: c.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
      }
      if (c.type === 'navigation_expression') {
        const parts: string[] = [];
        walk(c, (n: any) => { if (n.type === 'simple_identifier') parts.push(n.text); });
        if (parts.length >= 2) {
          const rn = parts[0];
          const method = parts[parts.length - 1];
          return { calledName: method, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
        }
        if (parts.length === 1) {
          return { calledName: parts[0], callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
        }
      }
    }
    return null;
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    walk(node, (n: any) => {
      if (n.type === 'delegation_specifier') {
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'user_type') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const t = c.namedChild(j);
              if (t.type === 'type_identifier') {
                calls.push({ calledName: t.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
              }
            }
          } else if (c.type === 'constructor_invocation') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const t = c.namedChild(j);
              if (t.type === 'user_type') {
                for (let k = 0; k < t.namedChildCount; k++) {
                  const ti = t.namedChild(k);
                  if (ti.type === 'type_identifier') {
                    calls.push({ calledName: ti.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
                  }
                }
              }
            }
          }
        }
      }
    });
    return calls;
  },

  isAsync(node) {
    return node.text?.includes('suspend ') ?? false;
  },

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['class_body']), new Set(['class_declaration', 'object_declaration']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// C# CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const csharpConfig: LangConfig = {
  functionTypes: [],
  classTypes: ['class_declaration', 'struct_declaration', 'enum_declaration', 'record_declaration'],
  interfaceTypes: ['interface_declaration'],
  methodTypes: ['method_declaration'],
  propertyTypes: ['property_declaration', 'field_declaration'],
  importTypes: ['using_directive'],
  callTypes: ['invocation_expression', 'object_creation_expression'],
  classBodyTypes: ['declaration_list'],
  constructorTypes: ['constructor_declaration'],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    return childText(node, 'name');
  },

  isExported(node, _name) {
    // C#: public modifier
    const mods = node.childForFieldName('modifiers');
    if (mods) {
      for (let i = 0; i < mods.childCount; i++) {
        if (mods.child(i)?.text === 'public') return true;
      }
    }
    // Top-level is accessible
    if (node.parent?.type === 'compilation_unit' || node.parent?.type === 'namespace_declaration') return true;
    return false;
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    return extractGenericParams(params);
  },

  extractReturnType(node) {
    const type = node.childForFieldName('type') ?? node.childForFieldName('returns');
    return type?.text ?? null;
  },

  extractImport(node) {
    // using System.Collections.Generic;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'qualified_name' || c.type === 'identifier') {
        const rawPath = c.text;
        const parts = rawPath.split('.');
        const last = parts[parts.length - 1]!;
        return [{
          rawPath, resolvedPath: null,
          namedBindings: [{ local: last, exported: last, isDefault: false }],
          isNamespace: true, namespaceName: rawPath,
        }];
      }
    }
    return [];
  },

  extractCall(node, typeEnv) {
    const line = node.startPosition.row + 1;
    if (node.type === 'object_creation_expression') {
      const type = node.childForFieldName('type');
      const args = node.childForFieldName('arguments');
      if (type) return { calledName: type.text, callForm: 'constructor' as const, receiverName: null, receiverType: null, line, argCount: countNamedChildren(args) };
      return null;
    }
    // invocation_expression
    const func = node.childForFieldName('function');
    if (!func) return null;
    const args = node.childForFieldName('arguments');
    const argCount = countNamedChildren(args);

    if (func.type === 'member_access_expression') {
      const obj = func.childForFieldName('expression');
      const name = func.childForFieldName('name');
      if (name) {
        const rn = obj?.type === 'identifier' ? obj.text : null;
        return { calledName: name.text, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
      }
    } else if (func.type === 'identifier') {
      return { calledName: func.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
    }
    return null;
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    const baseList = node.childForFieldName('bases');
    if (baseList) {
      for (let i = 0; i < baseList.namedChildCount; i++) {
        const base = baseList.namedChild(i);
        if (base) calls.push({ calledName: base.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
      }
    }
    return calls;
  },

  isAsync(node) {
    const mods = node.childForFieldName('modifiers');
    return mods?.text?.includes('async') ?? false;
  },

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['declaration_list']), new Set(['class_declaration', 'struct_declaration', 'interface_declaration']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// RUBY CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const rubyConfig: LangConfig = {
  functionTypes: ['method'],
  classTypes: ['class', 'module'],
  interfaceTypes: [],
  methodTypes: ['method', 'singleton_method'],
  propertyTypes: [],
  importTypes: ['call'], // require/require_relative are calls
  callTypes: ['call'],
  classBodyTypes: ['body_statement'],
  constructorTypes: [],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    return childText(node, 'name');
  },

  isExported(_node, name) {
    // Ruby: no explicit exports, treat everything as exported unless starts with _
    return !name.startsWith('_');
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    if (!params) return [];
    const result: ParamInfo[] = [];
    for (let i = 0; i < params.namedChildCount; i++) {
      const p = params.namedChild(i);
      if (p.type === 'identifier') {
        result.push({ name: p.text, type: null, isOptional: false, isRest: false });
      } else if (p.type === 'optional_parameter') {
        const name = childText(p, 'name') ?? p.namedChild(0)?.text ?? '?';
        result.push({ name, type: null, isOptional: true, isRest: false });
      } else if (p.type === 'splat_parameter' || p.type === 'hash_splat_parameter') {
        const name = p.namedChild(0)?.text ?? p.text;
        result.push({ name, type: null, isOptional: false, isRest: true });
      } else if (p.type === 'keyword_parameter') {
        const name = childText(p, 'name') ?? p.namedChild(0)?.text ?? '?';
        result.push({ name, type: null, isOptional: true, isRest: false });
      } else if (p.type === 'block_parameter') {
        const name = p.namedChild(0)?.text ?? '&block';
        result.push({ name, type: null, isOptional: true, isRest: false });
      }
    }
    return result;
  },

  extractReturnType: () => null,

  extractImport(node) {
    // Ruby: require 'foo' / require_relative 'foo'
    if (node.type !== 'call') return [];
    const method = childText(node, 'method');
    if (method !== 'require' && method !== 'require_relative') return [];
    const args = node.childForFieldName('arguments');
    if (!args) return [];
    const firstArg = args.namedChild(0);
    if (!firstArg) return [];
    const rawPath = firstArg.text.replace(/['"]/g, '');
    const parts = rawPath.split('/');
    const last = parts[parts.length - 1]!;
    return [{
      rawPath, resolvedPath: null,
      namedBindings: [{ local: last, exported: last, isDefault: false }],
      isNamespace: true, namespaceName: null,
    }];
  },

  extractCall(node, typeEnv) {
    if (node.type !== 'call') return null;
    const method = childText(node, 'method');
    if (!method) return null;
    // Skip require/require_relative (handled as imports)
    if (method === 'require' || method === 'require_relative') return null;
    // Skip include/extend/prepend (heritage)
    if (method === 'include' || method === 'extend' || method === 'prepend') return null;
    // Skip attr_* (property declarations)
    if (method.startsWith('attr_')) return null;

    const receiver = node.childForFieldName('receiver');
    const args = node.childForFieldName('arguments');
    const argCount = countNamedChildren(args);
    const line = node.startPosition.row + 1;

    if (receiver) {
      const rn = receiver.type === 'identifier' || receiver.type === 'constant' ? receiver.text : null;
      return { calledName: method, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
    }
    return { calledName: method, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    if (node.type === 'class') {
      const superclass = node.childForFieldName('superclass');
      if (superclass) {
        calls.push({ calledName: superclass.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
      }
    }
    // include/extend in body
    const body = node.childForFieldName('body');
    if (body) {
      walk(body, (n: any) => {
        if (n.type === 'call') {
          const m = childText(n, 'method');
          if (m === 'include' || m === 'extend' || m === 'prepend') {
            const args = n.childForFieldName('arguments');
            if (args) {
              for (let i = 0; i < args.namedChildCount; i++) {
                const arg = args.namedChild(i);
                if (arg?.type === 'constant' || arg?.type === 'scope_resolution') {
                  calls.push({ calledName: arg.text, callForm: 'constructor', receiverName: null, receiverType: null, line: n.startPosition.row + 1, argCount: 0 });
                }
              }
            }
          }
        }
      });
    }
    return calls;
  },

  isAsync: () => false,

  findParentClass(node) {
    let p = node.parent;
    while (p) {
      if (p.type === 'class' || p.type === 'module') return childText(p, 'name');
      if (p.type === 'program') break;
      p = p.parent;
    }
    return null;
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// PHP CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const phpConfig: LangConfig = {
  functionTypes: ['function_definition'],
  classTypes: ['class_declaration', 'enum_declaration'],
  interfaceTypes: ['interface_declaration', 'trait_declaration'],
  methodTypes: ['method_declaration'],
  propertyTypes: ['property_declaration'],
  importTypes: ['namespace_use_declaration'],
  callTypes: ['function_call_expression', 'member_call_expression', 'scoped_call_expression'],
  classBodyTypes: ['declaration_list'],
  constructorTypes: ['method_declaration'], // __construct
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    return childText(node, 'name');
  },

  isExported(node, _name) {
    // PHP: public modifier on methods/properties, top-level classes are always visible
    if (node.parent?.type === 'program' || node.parent?.type === 'namespace_definition') return true;
    const mods = node.childForFieldName('modifiers');
    if (mods) {
      for (let i = 0; i < mods.childCount; i++) {
        if (mods.child(i)?.text === 'public') return true;
      }
    }
    return false;
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    return extractGenericParams(params);
  },

  extractReturnType(node) {
    const rt = node.childForFieldName('return_type');
    return rt?.text ?? null;
  },

  extractImport(node) {
    const imports: ExtractedImport[] = [];
    walk(node, (n: any) => {
      if (n.type === 'namespace_use_clause') {
        const qn = n.namedChild(0);
        if (qn) {
          const rawPath = qn.text;
          const parts = rawPath.split('\\');
          const last = parts[parts.length - 1]!;
          const alias = n.childForFieldName('alias')?.text;
          imports.push({
            rawPath, resolvedPath: null,
            namedBindings: [{ local: alias ?? last, exported: last, isDefault: false }],
            isNamespace: false, namespaceName: null,
          });
        }
      }
    });
    return imports;
  },

  extractCall(node, typeEnv) {
    const line = node.startPosition.row + 1;

    if (node.type === 'function_call_expression') {
      const func = node.childForFieldName('function');
      const args = node.childForFieldName('arguments');
      if (func?.type === 'name') {
        return { calledName: func.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount: countNamedChildren(args) };
      }
      return null;
    }

    if (node.type === 'member_call_expression') {
      const obj = node.childForFieldName('object');
      const name = node.childForFieldName('name');
      const args = node.childForFieldName('arguments');
      if (name) {
        const rn = obj?.type === 'variable_name' ? obj.text : null;
        return { calledName: name.text, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount: countNamedChildren(args) };
      }
    }

    if (node.type === 'scoped_call_expression') {
      const name = node.childForFieldName('name');
      const args = node.childForFieldName('arguments');
      if (name) return { calledName: name.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount: countNamedChildren(args) };
    }

    return null;
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    const base = node.childForFieldName('base_clause');
    if (base) {
      for (let i = 0; i < base.namedChildCount; i++) {
        const b = base.namedChild(i);
        if (b) calls.push({ calledName: b.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
      }
    }
    const ifaces = node.childForFieldName('interfaces');
    if (ifaces) {
      for (let i = 0; i < ifaces.namedChildCount; i++) {
        const b = ifaces.namedChild(i);
        if (b) calls.push({ calledName: b.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
      }
    }
    return calls;
  },

  isAsync: () => false,

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['declaration_list']), new Set(['class_declaration', 'interface_declaration', 'trait_declaration']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// SWIFT CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const swiftConfig: LangConfig = {
  functionTypes: ['function_declaration'],
  classTypes: ['class_declaration'],
  interfaceTypes: ['protocol_declaration'],
  methodTypes: ['function_declaration'],
  propertyTypes: ['property_declaration'],
  importTypes: ['import_declaration'],
  callTypes: ['call_expression'],
  classBodyTypes: ['class_body', 'protocol_body'],
  constructorTypes: ['init_declaration'],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    if (node.type === 'class_declaration' || node.type === 'protocol_declaration') {
      // Swift class names are type_identifier
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c.type === 'type_identifier') return c.text;
      }
      return childText(node, 'name');
    }
    if (node.type === 'function_declaration' || node.type === 'protocol_function_declaration') {
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c.type === 'simple_identifier') return c.text;
      }
      return childText(node, 'name');
    }
    if (node.type === 'init_declaration') return 'init';
    return childText(node, 'name');
  },

  isExported(node, _name) {
    // Swift: check for private/fileprivate modifier
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c?.type === 'modifiers') {
        const text = c.text;
        if (text.includes('private') || text.includes('fileprivate')) return false;
      }
    }
    return true;
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters');
    if (!params) return [];
    const result: ParamInfo[] = [];
    for (let i = 0; i < params.namedChildCount; i++) {
      const p = params.namedChild(i);
      if (p.type === 'parameter') {
        let name = '?';
        let type: string | null = null;
        for (let j = 0; j < p.namedChildCount; j++) {
          const c = p.namedChild(j);
          if (c.type === 'simple_identifier') name = c.text;
          else if (c.type === 'type_annotation') type = c.namedChild(0)?.text ?? c.text;
        }
        result.push({ name, type, isOptional: false, isRest: p.text?.includes('...') ?? false });
      }
    }
    return result;
  },

  extractReturnType(node) {
    // Look for -> type
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'type_annotation' || c.type === 'function_type') {
        return c.text;
      }
    }
    return null;
  },

  extractImport(node) {
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'identifier') {
        const name = c.namedChild(0)?.text ?? c.text;
        return [{
          rawPath: name, resolvedPath: null,
          namedBindings: [{ local: name, exported: name, isDefault: false }],
          isNamespace: true, namespaceName: name,
        }];
      }
    }
    return [];
  },

  extractCall(node, typeEnv) {
    const line = node.startPosition.row + 1;
    // Swift call_expression has the callee as first child
    const callee = node.namedChild(0);
    if (!callee) return null;
    // Count args from call_suffix
    let argCount = 0;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'call_suffix') {
        const valArgs = c.childForFieldName('arguments') ?? c.namedChild(0);
        argCount = countNamedChildren(valArgs);
      }
    }

    if (callee.type === 'simple_identifier') {
      return { calledName: callee.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
    }
    if (callee.type === 'navigation_expression') {
      const parts: string[] = [];
      walk(callee, (n: any) => { if (n.type === 'simple_identifier') parts.push(n.text); });
      if (parts.length >= 2) {
        const rn = parts[0];
        const method = parts[parts.length - 1];
        return { calledName: method, callForm: 'member' as const, receiverName: rn, receiverType: rn ? typeEnv.get(rn) ?? null : null, line, argCount };
      }
    }
    return null;
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    walk(node, (n: any) => {
      if (n.type === 'inheritance_specifier') {
        const type = n.childForFieldName('inherits_from') ?? n.namedChild(0);
        if (type) {
          const name = type.type === 'user_type' ? type.namedChild(0)?.text ?? type.text : type.text;
          calls.push({ calledName: name, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
        }
      }
    });
    return calls;
  },

  isAsync(node) {
    return node.text?.includes('async ') ?? false;
  },

  findParentClass(node) {
    let p = node.parent;
    while (p) {
      if (p.type === 'class_body' || p.type === 'protocol_body') {
        const cls = p.parent;
        if (cls) {
          for (let i = 0; i < cls.namedChildCount; i++) {
            if (cls.namedChild(i).type === 'type_identifier') return cls.namedChild(i).text;
          }
        }
      }
      if (p.type === 'source_file') break;
      p = p.parent;
    }
    return null;
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// C CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const cConfig: LangConfig = {
  functionTypes: ['function_definition'],
  classTypes: ['struct_specifier', 'union_specifier', 'enum_specifier'],
  interfaceTypes: [],
  methodTypes: [],
  propertyTypes: ['field_declaration'],
  importTypes: ['preproc_include'],
  callTypes: ['call_expression'],
  classBodyTypes: ['field_declaration_list'],
  constructorTypes: [],
  nameField: 'declarator',
  paramsField: 'parameters',

  extractName(node) {
    if (node.type === 'function_definition') {
      // C function declarator chain: may be nested in pointer_declarator
      const decl = node.childForFieldName('declarator');
      if (!decl) return null;
      // Unwrap: pointer_declarator → function_declarator → identifier
      let d = decl;
      while (d && d.type !== 'identifier') {
        d = d.childForFieldName('declarator') ?? d.namedChild(0);
      }
      return d?.text ?? null;
    }
    if (node.type === 'struct_specifier' || node.type === 'union_specifier' || node.type === 'enum_specifier') {
      return childText(node, 'name');
    }
    if (node.type === 'type_definition') {
      return childText(node, 'declarator');
    }
    if (node.type === 'preproc_function_def' || node.type === 'preproc_def') {
      return childText(node, 'name');
    }
    return null;
  },

  isExported(_node, _name) {
    // C: everything in header files is exported, everything else is file-scoped
    // For simplicity, treat all non-static functions as exported
    return !_node.text?.trimStart().startsWith('static');
  },

  extractParams(node) {
    const decl = node.childForFieldName('declarator');
    if (!decl) return [];
    // Find function_declarator in chain
    let fd = decl;
    while (fd && fd.type !== 'function_declarator') {
      fd = fd.childForFieldName('declarator') ?? fd.namedChild(0);
    }
    if (!fd) return [];
    const params = fd.childForFieldName('parameters');
    if (!params) return [];
    const result: ParamInfo[] = [];
    for (let i = 0; i < params.namedChildCount; i++) {
      const p = params.namedChild(i);
      if (p.type === 'parameter_declaration') {
        const declr = p.childForFieldName('declarator');
        const type = p.childForFieldName('type');
        result.push({ name: declr?.text ?? '?', type: type?.text ?? null, isOptional: false, isRest: false });
      }
    }
    return result;
  },

  extractReturnType(node) {
    const type = node.childForFieldName('type');
    return type?.text ?? null;
  },

  extractImport(node) {
    const path = node.childForFieldName('path');
    if (!path) return [];
    const rawPath = path.text.replace(/[<>"]/g, '');
    return [{
      rawPath, resolvedPath: null,
      namedBindings: [], isNamespace: true, namespaceName: null,
    }];
  },

  extractCall(node, _typeEnv) {
    const func = node.childForFieldName('function');
    if (!func) return null;
    const args = node.childForFieldName('arguments');
    const argCount = countNamedChildren(args);
    const line = node.startPosition.row + 1;

    if (func.type === 'identifier') {
      return { calledName: func.text, callForm: 'free' as const, receiverName: null, receiverType: null, line, argCount };
    }
    if (func.type === 'field_expression') {
      const field = func.childForFieldName('field');
      const obj = func.childForFieldName('argument');
      if (field) {
        const rn = obj?.type === 'identifier' ? obj.text : null;
        return { calledName: field.text, callForm: 'member' as const, receiverName: rn, receiverType: null, line, argCount };
      }
    }
    return null;
  },

  isAsync: () => false,

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['field_declaration_list']), new Set(['struct_specifier', 'union_specifier']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// C++ CONFIG (extends C)
// ══════════════════════════════════════════════════════════════════════════════

const cppConfig: LangConfig = {
  ...cConfig,
  classTypes: ['class_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier'],
  interfaceTypes: [],
  methodTypes: ['function_definition'], // inside class body
  constructorTypes: ['function_definition'], // constructors look like functions
  classBodyTypes: ['field_declaration_list'],

  extractName(node) {
    if (node.type === 'class_specifier' || node.type === 'struct_specifier') {
      return childText(node, 'name');
    }
    if (node.type === 'namespace_definition') {
      return childText(node, 'name');
    }
    // C++ function: may have qualified_identifier
    if (node.type === 'function_definition') {
      const decl = node.childForFieldName('declarator');
      if (!decl) return null;
      let d = decl;
      while (d) {
        if (d.type === 'identifier' || d.type === 'field_identifier') return d.text;
        if (d.type === 'qualified_identifier') {
          return childText(d, 'name') ?? d.namedChild(d.namedChildCount - 1)?.text ?? null;
        }
        if (d.type === 'destructor_name') return d.text;
        if (d.type === 'operator_name') return d.text;
        d = d.childForFieldName('declarator') ?? d.namedChild(0);
      }
      return null;
    }
    return cConfig.extractName(node);
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    walk(node, (n: any) => {
      if (n.type === 'base_class_clause') {
        for (let i = 0; i < n.namedChildCount; i++) {
          const base = n.namedChild(i);
          if (base?.type === 'type_identifier' || base?.type === 'qualified_identifier') {
            calls.push({ calledName: base.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
          }
        }
      }
    });
    return calls;
  },

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['field_declaration_list']), new Set(['class_specifier', 'struct_specifier']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// DART CONFIG
// ══════════════════════════════════════════════════════════════════════════════

const dartConfig: LangConfig = {
  functionTypes: ['function_signature', 'function_body'],
  classTypes: ['class_definition', 'enum_declaration', 'mixin_declaration', 'extension_declaration'],
  interfaceTypes: [],
  methodTypes: ['method_signature', 'function_signature'],
  propertyTypes: ['declaration', 'getter_signature', 'setter_signature'],
  importTypes: ['import_or_export'],
  callTypes: ['identifier', 'selector'], // Dart calls are trickier
  classBodyTypes: ['class_body'],
  constructorTypes: ['constructor_signature'],
  nameField: 'name',
  paramsField: 'parameters',

  extractName(node) {
    return childText(node, 'name') ?? node.namedChild(0)?.text ?? null;
  },

  isExported(_node, name) {
    // Dart: private if starts with _
    return !name.startsWith('_');
  },

  extractParams(node) {
    const params = node.childForFieldName('parameters') ?? node.childForFieldName('formal_parameter_list');
    return extractGenericParams(params);
  },

  extractReturnType(node) {
    const type = node.childForFieldName('return_type') ?? node.childForFieldName('type');
    return type?.text ?? null;
  },

  extractImport(node) {
    const imports: ExtractedImport[] = [];
    walk(node, (n: any) => {
      if (n.type === 'configurable_uri' || n.type === 'uri') {
        const rawPath = n.text.replace(/['"]/g, '');
        const parts = rawPath.split('/');
        const last = parts[parts.length - 1]!.replace('.dart', '');
        imports.push({
          rawPath, resolvedPath: null,
          namedBindings: [{ local: last, exported: last, isDefault: false }],
          isNamespace: true, namespaceName: null,
        });
      }
    });
    return imports;
  },

  extractCall(_node, _typeEnv) {
    // Dart call extraction is handled specially in the main extract loop
    return null;
  },

  extractHeritage(node) {
    const calls: ExtractedCall[] = [];
    const line = node.startPosition.row + 1;
    // extends
    const superclass = node.childForFieldName('superclass');
    if (superclass) {
      for (let i = 0; i < superclass.namedChildCount; i++) {
        const c = superclass.namedChild(i);
        if (c.type === 'type_identifier') {
          calls.push({ calledName: c.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
        }
      }
    }
    // interfaces
    const interfaces = node.childForFieldName('interfaces');
    if (interfaces) {
      for (let i = 0; i < interfaces.namedChildCount; i++) {
        const c = interfaces.namedChild(i);
        if (c.type === 'type_identifier') {
          calls.push({ calledName: c.text, callForm: 'constructor', receiverName: null, receiverType: null, line, argCount: 0 });
        }
      }
    }
    return calls;
  },

  isAsync(node) {
    return node.text?.includes('async') ?? false;
  },

  findParentClass(node) {
    return genericFindParentClass(node, new Set(['class_body']), new Set(['class_definition', 'mixin_declaration']));
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// LANGUAGE REGISTRY
// ══════════════════════════════════════════════════════════════════════════════

const LANG_CONFIGS: Record<string, LangConfig> = {
  go: goConfig,
  rust: rustConfig,
  java: javaConfig,
  kotlin: kotlinConfig,
  c_sharp: csharpConfig,
  ruby: rubyConfig,
  php: phpConfig,
  swift: swiftConfig,
  c: cConfig,
  cpp: cppConfig,
  dart: dartConfig,
};

// ══════════════════════════════════════════════════════════════════════════════
// GENERIC EXTRACTOR ENGINE
// ══════════════════════════════════════════════════════════════════════════════

function createExtractor(config: LangConfig): Extractor {
  const functionSet = new Set(config.functionTypes);
  const classSet = new Set(config.classTypes);
  const interfaceSet = new Set(config.interfaceTypes);
  const methodSet = new Set(config.methodTypes);
  const propertySet = new Set(config.propertyTypes);
  const importSet = new Set(config.importTypes);
  const callSet = new Set(config.callTypes);
  const classBodySet = new Set(config.classBodyTypes);
  const constructorSet = new Set(config.constructorTypes);

  return {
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

      function isInsideClassBody(node: any): boolean {
        let p = node.parent;
        while (p) {
          if (classBodySet.has(p.type)) return true;
          if (p.type === 'program' || p.type === 'source_file' || p.type === 'translation_unit') break;
          p = p.parent;
        }
        return false;
      }

      walk(tree.rootNode, (node: any) => {
        const type = node.type;

        // ── Functions ──
        if (functionSet.has(type) && !isInsideClassBody(node)) {
          const name = config.extractName(node);
          if (name) {
            addSymbol({
              name, kind: 'function',
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              isExported: config.isExported(node, name),
              parentName: null,
              params: config.extractParams(node),
              returnType: config.extractReturnType(node),
              isAsync: config.isAsync(node),
              content: getContent(node),
            }, node);
          }
        }

        // ── Methods (functions inside class body) ──
        if (methodSet.has(type) && isInsideClassBody(node)) {
          const name = config.extractName(node);
          if (name) {
            addSymbol({
              name, kind: 'method',
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              isExported: false,
              parentName: config.findParentClass(node),
              params: config.extractParams(node),
              returnType: config.extractReturnType(node),
              isAsync: config.isAsync(node),
              content: getContent(node),
            }, node);
          }
        }

        // ── Constructors ──
        if (constructorSet.has(type) && isInsideClassBody(node)) {
          const name = config.extractName(node);
          if (name) {
            const isPhpConstruct = name === '__construct';
            addSymbol({
              name: isPhpConstruct ? 'constructor' : name,
              kind: 'method',
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              isExported: false,
              parentName: config.findParentClass(node),
              params: config.extractParams(node),
              returnType: null,
              isAsync: false,
              content: getContent(node, 300),
            }, node);
          }
        }

        // ── Classes ──
        if (classSet.has(type)) {
          const name = config.extractName(node);
          if (name) {
            addSymbol({
              name, kind: 'class',
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              isExported: config.isExported(node, name),
              parentName: null,
              params: [], returnType: null, isAsync: false, content: null,
            }, node);
            // Heritage
            if (config.extractHeritage) {
              calls.push(...config.extractHeritage(node));
            }
          }
        }

        // ── Interfaces ──
        if (interfaceSet.has(type)) {
          const name = config.extractName(node);
          if (name) {
            addSymbol({
              name, kind: 'interface',
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              isExported: config.isExported(node, name),
              parentName: null,
              params: [], returnType: null, isAsync: false, content: null,
            }, node);
            if (config.extractHeritage) {
              calls.push(...config.extractHeritage(node));
            }
          }
        }

        // ── Properties ──
        if (propertySet.has(type) && isInsideClassBody(node)) {
          const name = config.extractName(node);
          if (name) {
            addSymbol({
              name, kind: 'variable',
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              isExported: false,
              parentName: config.findParentClass(node),
              params: [], returnType: null, isAsync: false,
              content: getContent(node, 200),
            }, node);
          }
        }

        // ── Imports ──
        if (importSet.has(type)) {
          imports.push(...config.extractImport(node));
        }

        // ── Calls ──
        if (callSet.has(type)) {
          const call = config.extractCall(node, typeEnv);
          if (call) calls.push(call);
        }

        // ── Type env (variable declarations with type info) ──
        if (config.extractTypeEnv) {
          config.extractTypeEnv(node, typeEnv);
        }
      });

      // Handle Rust impl blocks and Go type_declaration for kind detection
      // (Go structs with interface_type → interface, not class)
      if (config === goConfig) {
        for (const sym of symbols) {
          // Check if it's actually an interface by looking at the node content
          if (sym.kind === 'class' && sym.content?.includes('interface')) {
            sym.kind = 'interface';
          }
        }
      }

      // Handle Rust impl blocks: also extract impl methods
      if (config === rustConfig) {
        walk(tree.rootNode, (node: any) => {
          if (node.type === 'impl_item') {
            const typeName = childText(node, 'type');
            const body = node.childForFieldName('body');
            if (body && typeName) {
              for (let i = 0; i < body.namedChildCount; i++) {
                const child = body.namedChild(i);
                if (child.type === 'function_item' && !seen.has(child.startIndex)) {
                  const name = childText(child, 'name');
                  if (name) {
                    addSymbol({
                      name, kind: 'method',
                      startLine: child.startPosition.row + 1,
                      endLine: child.endPosition.row + 1,
                      isExported: rustConfig.isExported(child, name),
                      parentName: typeName,
                      params: rustConfig.extractParams(child),
                      returnType: rustConfig.extractReturnType(child),
                      isAsync: rustConfig.isAsync(child),
                      content: getContent(child),
                    }, child);
                  }
                }
              }
            }
            // Heritage from impl
            if (config.extractHeritage) {
              calls.push(...config.extractHeritage(node));
            }
          }
        });
      }

      // Handle Go type_declaration: extract struct fields and interface methods
      if (config === goConfig) {
        walk(tree.rootNode, (node: any) => {
          if (node.type === 'type_declaration') {
            const spec = node.namedChild(0);
            if (!spec || spec.type !== 'type_spec') return;
            const typeName = childText(spec, 'name');
            const typeNode = spec.childForFieldName('type');
            if (!typeNode || !typeName) return;

            if (typeNode.type === 'struct_type') {
              const fields = typeNode.namedChild(0);
              if (fields) {
                for (let i = 0; i < fields.namedChildCount; i++) {
                  const field = fields.namedChild(i);
                  if (field.type === 'field_declaration' && !seen.has(field.startIndex)) {
                    // Named field (not embedded)
                    const fieldName = field.namedChild(0);
                    if (fieldName?.type === 'field_identifier') {
                      addSymbol({
                        name: fieldName.text, kind: 'variable',
                        startLine: field.startPosition.row + 1,
                        endLine: field.endPosition.row + 1,
                        isExported: goConfig.isExported(field, fieldName.text),
                        parentName: typeName,
                        params: [], returnType: field.namedChild(1)?.text ?? null,
                        isAsync: false, content: getContent(field, 200),
                      }, field);
                    }
                  }
                }
              }
            }

            if (typeNode.type === 'interface_type') {
              // Extract interface method signatures
              for (let i = 0; i < typeNode.namedChildCount; i++) {
                const child = typeNode.namedChild(i);
                if (child.type === 'method_spec' && !seen.has(child.startIndex)) {
                  const mName = childText(child, 'name');
                  if (mName) {
                    addSymbol({
                      name: mName, kind: 'method',
                      startLine: child.startPosition.row + 1,
                      endLine: child.endPosition.row + 1,
                      isExported: goConfig.isExported(child, mName),
                      parentName: typeName,
                      params: goConfig.extractParams(child),
                      returnType: null, isAsync: false,
                      content: getContent(child, 200),
                    }, child);
                  }
                }
              }
            }
          }
        });
      }

      // Handle C/C++ macros and typedefs
      if (config === cConfig || config === cppConfig) {
        walk(tree.rootNode, (node: any) => {
          if ((node.type === 'preproc_function_def' || node.type === 'preproc_def') && !seen.has(node.startIndex)) {
            const name = childText(node, 'name');
            if (name) {
              addSymbol({
                name, kind: 'function',
                startLine: node.startPosition.row + 1,
                endLine: node.endPosition.row + 1,
                isExported: true, parentName: null,
                params: [], returnType: null, isAsync: false,
                content: getContent(node, 200),
              }, node);
            }
          }
          if (node.type === 'type_definition' && !seen.has(node.startIndex)) {
            const name = childText(node, 'declarator');
            if (name) {
              addSymbol({
                name, kind: 'type_alias',
                startLine: node.startPosition.row + 1,
                endLine: node.endPosition.row + 1,
                isExported: true, parentName: null,
                params: [], returnType: null, isAsync: false,
                content: getContent(node, 200),
              }, node);
            }
          }
          // C++ namespace_definition
          if (node.type === 'namespace_definition' && !seen.has(node.startIndex)) {
            const name = childText(node, 'name');
            if (name) {
              addSymbol({
                name, kind: 'class', // namespace as class for grouping
                startLine: node.startPosition.row + 1,
                endLine: node.endPosition.row + 1,
                isExported: true, parentName: null,
                params: [], returnType: null, isAsync: false,
                content: null,
              }, node);
            }
          }
          // C++ template_declaration
          if (node.type === 'template_declaration' && !seen.has(node.startIndex)) {
            const inner = node.namedChild(node.namedChildCount - 1);
            if (inner && (inner.type === 'class_specifier' || inner.type === 'function_definition')) {
              const name = config.extractName(inner);
              if (name && !seen.has(inner.startIndex)) {
                addSymbol({
                  name, kind: inner.type === 'class_specifier' ? 'class' : 'function',
                  startLine: node.startPosition.row + 1,
                  endLine: node.endPosition.row + 1,
                  isExported: true, parentName: null,
                  params: inner.type === 'function_definition' ? config.extractParams(inner) : [],
                  returnType: config.extractReturnType(inner),
                  isAsync: false, content: getContent(node),
                }, node);
              }
            }
          }
          // new_expression for C++
          if (node.type === 'new_expression' && !seen.has(node.startIndex)) {
            const type = node.childForFieldName('type');
            if (type) {
              calls.push({
                calledName: type.text, callForm: 'constructor',
                receiverName: null, receiverType: null,
                line: node.startPosition.row + 1, argCount: 0,
              });
            }
          }
        });
      }

      // Dart: extract calls from expression_statement patterns
      if (config === dartConfig) {
        walk(tree.rootNode, (node: any) => {
          // Simple function calls and method calls in Dart
          if (node.type === 'assignable_expression' || node.type === 'cascade_section') {
            // Skip these complex patterns for now
          }
          // arguments node indicates a function call
          if (node.type === 'arguments') {
            const parent = node.parent;
            if (!parent) return;
            const prev = parent.type === 'selector' ? parent.parent : parent;
            if (!prev) return;
            let calledName: string | null = null;
            let callForm: 'free' | 'member' = 'free';
            let receiverName: string | null = null;

            // Look for identifier before arguments
            for (let i = 0; i < (prev.namedChildCount ?? 0); i++) {
              const c = prev.namedChild(i);
              if (c === node) break;
              if (c.type === 'identifier') {
                calledName = c.text;
              }
            }

            if (calledName) {
              calls.push({
                calledName, callForm, receiverName,
                receiverType: null,
                line: node.startPosition.row + 1,
                argCount: countNamedChildren(node),
              });
            }
          }
        });
      }

      return { symbols, imports, calls, typeEnv };
    },
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// EXPORTED EXTRACTORS
// ══════════════════════════════════════════════════════════════════════════════

export const goExtractor = createExtractor(goConfig);
export const rustExtractor = createExtractor(rustConfig);
export const javaExtractor = createExtractor(javaConfig);
export const kotlinExtractor = createExtractor(kotlinConfig);
export const csharpExtractor = createExtractor(csharpConfig);
export const rubyExtractor = createExtractor(rubyConfig);
export const phpExtractor = createExtractor(phpConfig);
export const swiftExtractor = createExtractor(swiftConfig);
export const cExtractor = createExtractor(cConfig);
export const cppExtractor = createExtractor(cppConfig);
export const dartExtractor = createExtractor(dartConfig);

/** Get the appropriate extractor for a language name */
export function getMultiLangExtractor(lang: string): Extractor | null {
  const config = LANG_CONFIGS[lang];
  if (!config) return null;
  // Return cached extractor
  switch (lang) {
    case 'go': return goExtractor;
    case 'rust': return rustExtractor;
    case 'java': return javaExtractor;
    case 'kotlin': return kotlinExtractor;
    case 'c_sharp': return csharpExtractor;
    case 'ruby': return rubyExtractor;
    case 'php': return phpExtractor;
    case 'swift': return swiftExtractor;
    case 'c': return cExtractor;
    case 'cpp': return cppExtractor;
    case 'dart': return dartExtractor;
    default: return null;
  }
}
