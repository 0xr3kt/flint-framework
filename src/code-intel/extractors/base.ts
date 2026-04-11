import type { ExtractionResult } from '../types.js';

export interface Extractor {
  extract(tree: any, filePath: string, content: string): ExtractionResult;
}

/** Check if a node is exported (has export keyword in ancestors or siblings). */
export function isExported(node: any): boolean {
  // Check direct parent: export function foo() {}
  let parent = node.parent;
  while (parent) {
    if (parent.type === 'export_statement' || parent.type === 'export_default_clause') return true;
    // For TS: export class, export interface, export type
    if (parent.type === 'program') break;
    parent = parent.parent;
  }
  // Check previous sibling for "export" keyword
  const prev = node.previousNamedSibling;
  if (prev?.type === 'export_statement') return true;
  return false;
}

/** Extract JSDoc/TSDoc comment above a node. */
export function getDocComment(node: any): string | null {
  const prev = node.previousSibling;
  if (prev?.type === 'comment') {
    const text = prev.text as string;
    if (text.startsWith('/**')) return text;
  }
  return null;
}

/** Extract return type annotation from a function-like node. */
export function getReturnType(node: any): string | null {
  // Look for return_type or type_annotation child
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child.type === 'type_annotation') {
      return child.namedChild(0)?.text ?? null;
    }
  }
  return null;
}
