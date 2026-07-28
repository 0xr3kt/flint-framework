import { extname } from 'node:path';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { extractVueScriptBlock } from './extractors/vue-sfc.js';

// web-tree-sitter typings
type Parser = any;
type Tree = any;
type Language = any;

const __dirname = dirname(fileURLToPath(import.meta.url));

let ParserClass: any = null;
let LanguageClass: any = null;
let initialized = false;
const languageCache = new Map<string, Language>();
const parserCache = new Map<string, Parser>();

const EXT_TO_LANG: Record<string, string> = {
  // TypeScript / JavaScript
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  // Python
  '.py': 'python',
  // Go
  '.go': 'go',
  // Rust
  '.rs': 'rust',
  // Java
  '.java': 'java',
  // Kotlin
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  // C#
  '.cs': 'c_sharp',
  // Ruby
  '.rb': 'ruby',
  '.rake': 'ruby',
  '.gemspec': 'ruby',
  // PHP
  '.php': 'php',
  '.phtml': 'php',
  '.php3': 'php',
  '.php4': 'php',
  '.php5': 'php',
  '.php8': 'php',
  // Swift
  '.swift': 'swift',
  // C
  '.c': 'c',
  '.h': 'c',
  // C++
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  // Dart — disabled: tree-sitter-dart WASM is ABI 15, web-tree-sitter supports up to 14
  // '.dart': 'dart',
  // Vue (uses TypeScript grammar for <script> blocks)
  '.vue': 'vue',
};

const _require = createRequire(import.meta.url);

function wasmPath(lang: string): string {
  const pkgPath = _require.resolve('tree-sitter-wasms/package.json');
  return join(dirname(pkgPath), 'out', `tree-sitter-${lang}.wasm`);
}

async function ensureInit(): Promise<void> {
  if (initialized) return;
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
  if (nodeMajor >= 24) {
    throw new Error(
      `DevSync code intelligence supports Node 20-23; detected Node ${process.versions.node}. `
      + 'Use Node 22 LTS to avoid a native web-tree-sitter crash.',
    );
  }
  const mod = await import('web-tree-sitter');
  ParserClass = mod.Parser ?? mod.default;
  LanguageClass = mod.Language ?? ParserClass.Language;
  await ParserClass.init();
  initialized = true;
}

async function getLanguage(lang: string): Promise<Language> {
  const cached = languageCache.get(lang);
  if (cached) return cached;
  const language = await LanguageClass.load(wasmPath(lang));
  languageCache.set(lang, language);
  return language;
}

async function getParser(lang: string): Promise<Parser> {
  const cached = parserCache.get(lang);
  if (cached) return cached;
  const parser = new ParserClass();
  parser.setLanguage(await getLanguage(lang));
  parserCache.set(lang, parser);
  return parser;
}

export async function parseSource(filePath: string, content: string): Promise<Tree | null> {
  await ensureInit();

  const ext = extname(filePath);
  let langName = EXT_TO_LANG[ext];
  if (!langName) return null;

  try {
    let source = content;
    if (langName === 'vue') {
      const script = extractVueScriptBlock(content);
      if (!script) return null;
      source = script.content;
      langName = script.language === 'tsx' || script.language === 'jsx' ? 'tsx' : 'typescript';
    }

    const parser = await getParser(langName);
    const tree = parser.parse(source);
    return tree;
  } catch (err) {
    console.error(`[code-intel] Parse error for ${filePath}:`, err);
    return null;
  }
}

export function getLanguageName(filePath: string): string | null {
  return EXT_TO_LANG[extname(filePath)] ?? null;
}

export function isSupportedSourcePath(filePath: string): boolean {
  return EXT_TO_LANG[extname(filePath)] !== undefined;
}

export { type Tree, type Parser };
