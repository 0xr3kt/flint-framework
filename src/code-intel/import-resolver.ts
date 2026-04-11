import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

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

function tryResolve(basePath: string): string | null {
  // Try exact path
  if (existsSync(basePath) && !basePath.endsWith('/')) {
    // Could be a file
    try {
      const stat = require('fs').statSync(basePath);
      if (stat.isFile()) return basePath;
    } catch { /* */ }
  }

  // Try with extensions
  for (const ext of EXTENSIONS) {
    const withExt = basePath + ext;
    if (existsSync(withExt)) return withExt;
  }

  // Try as directory with index file
  for (const ext of EXTENSIONS) {
    const indexPath = join(basePath, 'index' + ext);
    if (existsSync(indexPath)) return indexPath;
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
): string | null {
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
    return tryResolve(base);
  }

  // 2. Absolute imports (rare but possible)
  if (rawPath.startsWith('/')) {
    return tryResolve(rawPath);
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
            const resolved = tryResolve(join(baseUrl, mappedBase, rest));
            if (resolved) return resolved;
          }
        }
      }
      // Exact match
      if (pattern === rawPath) {
        for (const mapping of mappings) {
          const resolved = tryResolve(join(baseUrl, mapping));
          if (resolved) return resolved;
        }
      }
    }
  }

  // 4. Try as relative to baseUrl
  if (tsConfig?.baseUrl) {
    const baseUrl = resolve(repoPath, tsConfig.baseUrl);
    const resolved = tryResolve(join(baseUrl, rawPath));
    if (resolved) return resolved;
  }

  return null; // external/unresolvable
}

export function clearTsConfigCache(): void {
  tsConfigCache.clear();
}
