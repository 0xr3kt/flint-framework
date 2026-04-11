import { extname } from 'node:path';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// web-tree-sitter typings
type Parser = any;
type Tree = any;
type Language = any;

const __dirname = dirname(fileURLToPath(import.meta.url));

let ParserClass: any = null;
let initialized = false;
const languageCache = new Map<string, Language>();

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
};

const _require = createRequire(import.meta.url);

function wasmPath(lang: string): string {
  const pkgPath = _require.resolve('tree-sitter-wasms/package.json');
  return join(dirname(pkgPath), 'out', `tree-sitter-${lang}.wasm`);
}

async function ensureInit(): Promise<void> {
  if (initialized) return;
  const mod = await import('web-tree-sitter');
  ParserClass = mod.default;
  await ParserClass.init();
  initialized = true;
}

async function getLanguage(lang: string): Promise<Language> {
  const cached = languageCache.get(lang);
  if (cached) return cached;
  const language = await ParserClass.Language.load(wasmPath(lang));
  languageCache.set(lang, language);
  return language;
}

export async function parseSource(filePath: string, content: string): Promise<Tree | null> {
  await ensureInit();

  const ext = extname(filePath);
  const langName = EXT_TO_LANG[ext];
  if (!langName) return null;

  try {
    const language = await getLanguage(langName);
    const parser = new ParserClass();
    parser.setLanguage(language);
    const tree = parser.parse(content);
    parser.delete();
    return tree;
  } catch (err) {
    console.error(`[code-intel] Parse error for ${filePath}:`, err);
    return null;
  }
}

export function getLanguageName(filePath: string): string | null {
  return EXT_TO_LANG[extname(filePath)] ?? null;
}

export { type Tree, type Parser };
