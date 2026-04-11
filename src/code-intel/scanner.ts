import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import type { ScannedFile } from './types.js';

const ALWAYS_SKIP = new Set([
  'node_modules', 'dist', '.git', 'vendor', 'coverage',
  '__pycache__', '.next', '.nuxt', '.output', '.cache', '.turbo',
  '.svelte-kit', '.vercel', '.netlify', '.venv', 'venv', 'env',
]);

const SUPPORTED_EXTENSIONS = new Set([
  // JavaScript / TypeScript
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  // Python
  '.py',
  // Java
  '.java',
  // C / C++
  '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hxx', '.hh',
  // C#
  '.cs',
  // Go
  '.go',
  // Ruby
  '.rb', '.rake', '.gemspec',
  // Rust
  '.rs',
  // PHP
  '.php', '.phtml', '.php3', '.php4', '.php5', '.php8',
  // Kotlin
  '.kt', '.kts',
  // Swift
  '.swift',
  // Dart
  '.dart',
  // Vue
  '.vue',
  // COBOL
  '.cbl', '.cob', '.cpy', '.cobol',
]);

const MAX_FILE_SIZE = 1024 * 1024; // 1MB

/** Parse .gitignore into a set of directory/file patterns (simple matching). */
function loadGitignorePatterns(repoPath: string): Set<string> {
  const patterns = new Set<string>();
  const gitignorePath = join(repoPath, '.gitignore');
  if (!existsSync(gitignorePath)) return patterns;

  const content = readFileSync(gitignorePath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    // Strip trailing slashes for directory matching
    patterns.add(trimmed.replace(/\/+$/, ''));
  }
  return patterns;
}

function shouldSkipDir(name: string, gitignore: Set<string>): boolean {
  if (ALWAYS_SKIP.has(name)) return true;
  if (gitignore.has(name)) return true;
  return false;
}

function shouldSkipFile(_relativePath: string, _gitignore: Set<string>): boolean {
  // Gitignore filtering is handled at the directory level via ALWAYS_SKIP.
  // The old pattern-prefix matching caused false positives (e.g. "out" matching
  // "output/", "build" matching "builder/src/"). Source files already survive
  // extension + size checks, so additional gitignore filtering is unnecessary.
  return false;
}

/** Walk a repository and return all parseable source files. */
export function scanRepository(repoPath: string): ScannedFile[] {
  const gitignore = loadGitignorePatterns(repoPath);
  const results: ScannedFile[] = [];

  function walk(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (!shouldSkipDir(entry, gitignore)) walk(fullPath);
      } else if (stat.isFile()) {
        const ext = extname(entry);
        if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
        if (stat.size > MAX_FILE_SIZE) continue;

        const rel = relative(repoPath, fullPath);
        if (shouldSkipFile(rel, gitignore)) continue;

        results.push({ filePath: fullPath, relativePath: rel, size: stat.size });
      }
    }
  }

  walk(repoPath);
  return results;
}
