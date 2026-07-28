import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const PYTHON_EXTENSIONS = ['.py', '.pyi'];

// ESM-style `.js` imports that compile from TypeScript: rewrite the suffix
// and retry resolution so `./foo.js` matches `./foo.ts`.
const JS_TO_TS_REWRITES: Array<[RegExp, string[]]> = [
  [/\.js$/, ['.ts', '.tsx']],
  [/\.mjs$/, ['.mts']],
  [/\.cjs$/, ['.cts']],
  [/\.jsx$/, ['.tsx']],
];

interface TsConfig {
  baseUrl?: string;
  paths?: Record<string, string[]>;
}

const tsConfigCache = new Map<string, TsConfig | null>();

function loadTsConfig(repoPath: string): TsConfig | null {
  const cached = tsConfigCache.get(repoPath);
  if (cached !== undefined) return cached;

  const tsConfigPath = join(repoPath, 'tsconfig.json');
  if (!existsSync(tsConfigPath)) {
    tsConfigCache.set(repoPath, null);
    return null;
  }

  try {
    // Strip comments (// and /* */) for JSON parsing
    const raw = readFileSync(tsConfigPath, 'utf-8')
      .replace(/\/\/.*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const parsed = JSON.parse(raw) as { compilerOptions?: TsConfig };
    const config = parsed.compilerOptions ?? {};
    tsConfigCache.set(repoPath, config);
    return config;
  } catch {
    tsConfigCache.set(repoPath, null);
    return null;
  }
}

function isKnownFile(
  filePath: string,
  repositoryFiles?: ReadonlySet<string>,
): boolean {
  if (repositoryFiles) return repositoryFiles.has(filePath);
  if (!existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function tryResolve(
  basePath: string,
  repositoryFiles?: ReadonlySet<string>,
): string | null {
  // Try exact path
  if (!basePath.endsWith('/') && isKnownFile(basePath, repositoryFiles)) {
    return basePath;
  }

  // Rewrite ESM-style .js/.mjs/.cjs/.jsx imports to their TS equivalents
  // (NodeNext/ESM TypeScript emits .js but the source is .ts)
  for (const [pattern, replacements] of JS_TO_TS_REWRITES) {
    if (pattern.test(basePath)) {
      for (const ext of replacements) {
        const rewritten = basePath.replace(pattern, ext);
        if (isKnownFile(rewritten, repositoryFiles)) return rewritten;
      }
    }
  }

  // Try with extensions
  for (const ext of EXTENSIONS) {
    const withExt = basePath + ext;
    if (isKnownFile(withExt, repositoryFiles)) return withExt;
  }

  // Try as directory with index file
  for (const ext of EXTENSIONS) {
    const indexPath = join(basePath, 'index' + ext);
    if (isKnownFile(indexPath, repositoryFiles)) return indexPath;
  }

  return null;
}

function tryResolvePythonModule(
  basePath: string,
  repositoryFiles?: ReadonlySet<string>,
): string | null {
  if (isKnownFile(basePath, repositoryFiles)) return basePath;

  for (const ext of PYTHON_EXTENSIONS) {
    const modulePath = `${basePath}${ext}`;
    if (isKnownFile(modulePath, repositoryFiles)) return modulePath;
  }

  for (const ext of PYTHON_EXTENSIONS) {
    const packagePath = join(basePath, `__init__${ext}`);
    if (isKnownFile(packagePath, repositoryFiles)) return packagePath;
  }

  return null;
}

function resolvePythonImport(
  rawPath: string,
  importerPath: string,
  repoPath: string,
  repositoryFiles?: ReadonlySet<string>,
): string | null {
  const relativeMatch = rawPath.match(/^(\.+)(.*)$/);
  const moduleName = relativeMatch?.[2] ?? rawPath;
  if (!moduleName || !/^[\p{L}\p{N}_.]+$/u.test(moduleName)) return null;

  const modulePath = moduleName.replaceAll('.', '/');
  const normalizedRepo = resolve(repoPath);

  if (relativeMatch) {
    let packageRoot = dirname(importerPath);
    for (let level = 1; level < relativeMatch[1].length; level++) {
      packageRoot = dirname(packageRoot);
    }
    const candidate = resolve(packageRoot, modulePath);
    if (!candidate.startsWith(`${normalizedRepo}/`)) return null;
    return tryResolvePythonModule(candidate, repositoryFiles);
  }

  // Python projects commonly place import roots below the repository root
  // (for example backend/app or src/package). Walk importer ancestors so
  // absolute package imports resolve without project-specific path rules.
  let searchRoot = dirname(importerPath);
  while (
    searchRoot === normalizedRepo ||
    searchRoot.startsWith(`${normalizedRepo}/`)
  ) {
    const resolved = tryResolvePythonModule(
      join(searchRoot, modulePath),
      repositoryFiles,
    );
    if (resolved) return resolved;
    if (searchRoot === normalizedRepo) break;
    searchRoot = dirname(searchRoot);
  }

  return null;
}

/**
 * Resolve an import path to an absolute file path.
 * Returns null for unresolvable (external) imports.
 */
export function resolveImportPath(
  rawPath: string,
  importerPath: string,
  repoPath: string,
  repositoryFiles?: ReadonlySet<string>,
): string | null {
  if (importerPath.endsWith('.py') || importerPath.endsWith('.pyi')) {
    const pythonImport = resolvePythonImport(
      rawPath,
      importerPath,
      repoPath,
      repositoryFiles,
    );
    if (pythonImport) return pythonImport;
  }

  // Skip node_modules / external packages
  if (!rawPath.startsWith('.') && !rawPath.startsWith('/') && !rawPath.startsWith('@/')) {
    // Could be a tsconfig alias — check below
    // But first, if it's clearly a package name, skip
    if (!rawPath.includes('/') || rawPath.startsWith('@')) {
      // Might be tsconfig paths, check below
    }
  }

  // 1. Relative imports
  if (rawPath.startsWith('.')) {
    const base = resolve(dirname(importerPath), rawPath);
    return tryResolve(base, repositoryFiles);
  }

  // 2. Absolute imports (rare but possible)
  if (rawPath.startsWith('/')) {
    return tryResolve(rawPath, repositoryFiles);
  }

  // 3. tsconfig paths
  const tsConfig = loadTsConfig(repoPath);
  if (tsConfig?.paths) {
    const baseUrl = tsConfig.baseUrl ? resolve(repoPath, tsConfig.baseUrl) : repoPath;

    for (const [pattern, mappings] of Object.entries(tsConfig.paths)) {
      // Handle wildcard patterns: "@/*" → ["src/*"]
      if (pattern.endsWith('/*')) {
        const prefix = pattern.slice(0, -2);
        if (rawPath.startsWith(prefix + '/') || rawPath === prefix) {
          const rest = rawPath.slice(prefix.length + 1);
          for (const mapping of mappings) {
            const mappedBase = mapping.endsWith('/*') ? mapping.slice(0, -2) : mapping;
            const resolved = tryResolve(
              join(baseUrl, mappedBase, rest),
              repositoryFiles,
            );
            if (resolved) return resolved;
          }
        }
      }
      // Exact match
      if (pattern === rawPath) {
        for (const mapping of mappings) {
          const resolved = tryResolve(
            join(baseUrl, mapping),
            repositoryFiles,
          );
          if (resolved) return resolved;
        }
      }
    }
  }

  // 4. Try as relative to baseUrl
  if (tsConfig?.baseUrl) {
    const baseUrl = resolve(repoPath, tsConfig.baseUrl);
    const resolved = tryResolve(join(baseUrl, rawPath), repositoryFiles);
    if (resolved) return resolved;
  }

  return null; // external/unresolvable
}

export function clearTsConfigCache(): void {
  tsConfigCache.clear();
}
