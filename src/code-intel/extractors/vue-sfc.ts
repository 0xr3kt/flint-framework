/**
 * Vue Single-File Component (SFC) extractor.
 *
 * Parses .vue files by:
 *   1. Extracting the <script setup> or <script> block
 *   2. Running the TypeScript/JavaScript extractor on that code
 *   3. Marking all top-level bindings in <script setup> as implicitly exported
 *      (Vue's compiler exposes them to the template)
 *   4. Adjusting line numbers to match original .vue file positions
 */
import type { Extractor } from './base.js';
import type { ExtractionResult } from '../types.js';
import { typescriptExtractor } from './typescript.js';

interface ScriptBlock {
  content: string;
  startLine: number;   // 1-indexed line where <script> tag opens in .vue
  lineOffset: number;  // how many lines to add to inner line numbers
  isSetup: boolean;
  language: string;
}

export function extractVueScriptBlock(vueContent: string): ScriptBlock | null {
  const match = /<script\b([^>]*)>/i.exec(vueContent);
  if (!match || match.index === undefined) return null;

  const tagEnd = match.index + match[0].length;
  const closingIdx = vueContent.indexOf('</script>', tagEnd);
  if (closingIdx === -1) return null;

  const content = vueContent.slice(tagEnd, closingIdx);
  const attributes = match[1] ?? '';
  const isSetup = /(?:^|\s)setup(?:\s|=|$)/i.test(attributes);
  const language = /\blang\s*=\s*['"]([^'"]+)['"]/i.exec(attributes)?.[1]?.toLowerCase() ?? 'js';

  // Compute line offset: lines up to and including <script> tag
  const beforeScript = vueContent.slice(0, tagEnd);
  const lineOffset = (beforeScript.match(/\n/g) ?? []).length;
  const startLine = lineOffset + 1;

  return { content, startLine, lineOffset, isSetup, language };
}

export const vueSfcExtractor: Extractor = {
  extract(tree: any, filePath: string, content: string): ExtractionResult {
    // If tree-sitter parsed the whole .vue file, we still need to locate the
    // script block in the raw content and re-extract from just that region.
    // The parser may have used tree-sitter-vue or tree-sitter-typescript.

    const scriptBlock = extractVueScriptBlock(content);
    if (!scriptBlock) {
      return { symbols: [], imports: [], calls: [], typeEnv: new Map() };
    }

    const tsResult = typescriptExtractor.extract(tree, filePath, scriptBlock.content);

    // Adjust line numbers and mark script-setup symbols as exported
    const adjustedSymbols = tsResult.symbols.map(sym => ({
      ...sym,
      startLine: sym.startLine + scriptBlock.lineOffset,
      endLine: sym.endLine + scriptBlock.lineOffset,
      isExported: scriptBlock.isSetup ? true : sym.isExported,
    }));
    const adjustedCalls = tsResult.calls.map(call => ({
      ...call,
      line: call.line + scriptBlock.lineOffset,
    }));

    return {
      symbols: adjustedSymbols,
      imports: tsResult.imports,
      calls: adjustedCalls,
      typeEnv: tsResult.typeEnv,
    };
  },
};
