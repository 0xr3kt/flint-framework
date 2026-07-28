/**
 * Framework detection + route extraction.
 * Detects 30+ frameworks and extracts routes/endpoints.
 *
 * Supports: Express, Fastify, Hono, Next.js (App+Pages), Nuxt, SvelteKit,
 * Remix, FastAPI, Flask, Django, Spring Boot, Ktor, Laravel, Rails,
 * ASP.NET, Gin, Echo, Fiber, Actix-web, Rocket, Vapor, Phoenix, Flutter, etc.
 */
import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export interface DetectedRoute {
  path: string;
  method: string;
  handlerId: string;
  handlerName: string;
  filePath: string;
  framework: string;
  line: number;
}

export interface FrameworkHint {
  framework: string;
  entryPointMultiplier: number;
  reason: string;
}

export interface FrameworkDetectionResult {
  framework: string | null;
  routes: DetectedRoute[];
  hints: FrameworkHint[];
}

export interface FrameworkSymbolRecord {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  is_exported: number;
  content: string | null;
}

function isTestSource(filePath: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?)\//.test(filePath)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filePath);
}

function stripJavaScriptComments(source: string): string {
  let result = '';
  let state:
    | 'code'
    | 'single'
    | 'double'
    | 'template'
    | 'regex'
    | 'regex_class'
    | 'line'
    | 'block' = 'code';
  let escaped = false;
  let previousSignificant = '';

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];

    if (state === 'line') {
      if (char === '\n') {
        state = 'code';
        result += '\n';
      } else {
        result += ' ';
      }
      continue;
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        result += '  ';
        index++;
        state = 'code';
      } else {
        result += char === '\n' ? '\n' : ' ';
      }
      continue;
    }

    if (escaped) {
      result += char;
      escaped = false;
      continue;
    }
    if (state !== 'code' && char === '\\') {
      result += char;
      escaped = true;
      continue;
    }
    if (state === 'single') {
      result += char;
      if (char === "'") {
        state = 'code';
        previousSignificant = char;
      }
      continue;
    }
    if (state === 'double') {
      result += char;
      if (char === '"') {
        state = 'code';
        previousSignificant = char;
      }
      continue;
    }
    if (state === 'template') {
      result += char;
      if (char === '`') {
        state = 'code';
        previousSignificant = char;
      }
      continue;
    }
    if (state === 'regex_class') {
      result += char;
      if (char === ']') state = 'regex';
      continue;
    }
    if (state === 'regex') {
      result += char;
      if (char === '[') {
        state = 'regex_class';
      } else if (char === '/') {
        state = 'code';
        previousSignificant = char;
      }
      continue;
    }

    if (char === '/' && next === '/') {
      result += '  ';
      index++;
      state = 'line';
    } else if (char === '/' && next === '*') {
      result += '  ';
      index++;
      state = 'block';
    } else if (
      char === '/'
      && (!previousSignificant || /[=([{!?:;,<>+\-*%&|^~]/.test(previousSignificant))
    ) {
      result += char;
      state = 'regex';
    } else {
      result += char;
      if (char === "'") state = 'single';
      else if (char === '"') state = 'double';
      else if (char === '`') state = 'template';
      else if (!/\s/.test(char)) previousSignificant = char;
    }
  }

  return result;
}

// ── Path-based framework detection (30+ frameworks) ─────────────────────────

const PATH_FRAMEWORK_RULES: Array<{
  pattern: RegExp;
  framework: string;
  multiplier: number;
  reason: string;
}> = [
  // ── JavaScript/TypeScript ──
  { pattern: /\/app\/.*\/route\.(ts|js)$/, framework: 'nextjs', multiplier: 3.0, reason: 'Next.js App Router API route' },
  { pattern: /\/app\/.*\/page\.(tsx|jsx|ts|js)$/, framework: 'nextjs', multiplier: 3.0, reason: 'Next.js App Router page' },
  { pattern: /\/app\/.*\/layout\.(tsx|jsx|ts|js)$/, framework: 'nextjs', multiplier: 2.0, reason: 'Next.js layout' },
  { pattern: /\/pages\/.*\.(tsx|jsx|ts|js)$/, framework: 'nextjs', multiplier: 3.0, reason: 'Next.js Pages Router' },
  { pattern: /\/pages\/api\/.*\.(ts|js)$/, framework: 'nextjs', multiplier: 3.0, reason: 'Next.js API route' },
  { pattern: /\/server\/api\/.*\.(ts|js)$/, framework: 'nuxt', multiplier: 3.0, reason: 'Nuxt server API' },
  { pattern: /\/routes\/.*\+server\.(ts|js)$/, framework: 'sveltekit', multiplier: 3.0, reason: 'SvelteKit server route' },
  { pattern: /\/routes\/.*\+page\.svelte$/, framework: 'sveltekit', multiplier: 2.5, reason: 'SvelteKit page' },
  { pattern: /\/app\/routes\/.*\.(tsx|jsx)$/, framework: 'remix', multiplier: 3.0, reason: 'Remix route' },
  { pattern: /\/_layout\.(tsx|jsx)$/, framework: 'expo', multiplier: 2.0, reason: 'Expo Router layout' },
  { pattern: /\/\+index\.(tsx|jsx)$/, framework: 'expo', multiplier: 1.5, reason: 'Expo Router index' },
  { pattern: /\/api\/\+http\.(ts|js)$/, framework: 'expo', multiplier: 3.0, reason: 'Expo API route' },

  // ── Python ──
  { pattern: /\/views\.py$/, framework: 'django', multiplier: 3.0, reason: 'Django view' },
  { pattern: /\/urls\.py$/, framework: 'django', multiplier: 2.0, reason: 'Django URL conf' },
  { pattern: /\/serializers\.py$/, framework: 'django-rest', multiplier: 2.5, reason: 'DRF serializer' },
  { pattern: /\/routers\/.*\.py$/, framework: 'fastapi', multiplier: 2.5, reason: 'FastAPI router' },
  { pattern: /\/endpoints\/.*\.py$/, framework: 'fastapi', multiplier: 2.5, reason: 'FastAPI endpoint' },

  // ── Java/Kotlin ──
  { pattern: /Controller\.java$/, framework: 'spring', multiplier: 3.0, reason: 'Spring Controller' },
  { pattern: /Service\.java$/, framework: 'spring', multiplier: 1.8, reason: 'Spring Service' },
  { pattern: /Repository\.java$/, framework: 'spring', multiplier: 1.5, reason: 'Spring Repository' },
  { pattern: /Controller\.kt$/, framework: 'ktor', multiplier: 3.0, reason: 'Ktor Controller' },
  { pattern: /Routes\.kt$/, framework: 'ktor', multiplier: 3.0, reason: 'Ktor Routes' },

  // ── PHP ──
  { pattern: /\/routes\/.*\.php$/, framework: 'laravel', multiplier: 3.0, reason: 'Laravel route file' },
  { pattern: /Controllers\/.*Controller\.php$/, framework: 'laravel', multiplier: 3.0, reason: 'Laravel Controller' },
  { pattern: /\/app\/Http\/Middleware\/.*\.php$/, framework: 'laravel', multiplier: 2.0, reason: 'Laravel Middleware' },
  { pattern: /\/app\/Jobs\/.*\.php$/, framework: 'laravel', multiplier: 1.5, reason: 'Laravel Job' },
  { pattern: /\/app\/Listeners\/.*\.php$/, framework: 'laravel', multiplier: 1.5, reason: 'Laravel Listener' },

  // ── Ruby ──
  { pattern: /\/controllers\/.*_controller\.rb$/, framework: 'rails', multiplier: 3.0, reason: 'Rails Controller' },
  { pattern: /\/config\/routes\.rb$/, framework: 'rails', multiplier: 3.0, reason: 'Rails routes' },
  { pattern: /\/app\/models\/.*\.rb$/, framework: 'rails', multiplier: 1.5, reason: 'Rails Model' },
  { pattern: /\/app\/jobs\/.*\.rb$/, framework: 'rails', multiplier: 1.5, reason: 'Rails Job' },

  // ── Go ──
  { pattern: /\/handlers?\/.*\.go$/, framework: 'go-http', multiplier: 2.5, reason: 'Go HTTP handler' },
  { pattern: /\/routes?\.go$/, framework: 'go-http', multiplier: 3.0, reason: 'Go route definitions' },
  { pattern: /\/cmd\/.*\/main\.go$/, framework: 'go-cli', multiplier: 3.0, reason: 'Go CLI entrypoint' },

  // ── Rust ──
  { pattern: /\/handlers?\/.*\.rs$/, framework: 'actix', multiplier: 2.5, reason: 'Rust HTTP handler' },
  { pattern: /\/routes?\.rs$/, framework: 'actix', multiplier: 3.0, reason: 'Rust route definitions' },

  // ── C# ──
  { pattern: /Controllers\/.*Controller\.cs$/, framework: 'aspnet', multiplier: 3.0, reason: 'ASP.NET Controller' },
  { pattern: /\/Program\.cs$/, framework: 'aspnet', multiplier: 2.0, reason: 'ASP.NET Program entry' },
  { pattern: /\/Startup\.cs$/, framework: 'aspnet', multiplier: 2.0, reason: 'ASP.NET Startup' },
  { pattern: /\/Hubs\/.*Hub\.cs$/, framework: 'signalr', multiplier: 2.5, reason: 'SignalR Hub' },

  // ── Swift ──
  { pattern: /ViewController\.swift$/, framework: 'uikit', multiplier: 2.5, reason: 'UIKit ViewController' },
  { pattern: /\/ContentView\.swift$/, framework: 'swiftui', multiplier: 2.5, reason: 'SwiftUI ContentView' },

  // ── Dart/Flutter ──
  { pattern: /\/lib\/main\.dart$/, framework: 'flutter', multiplier: 3.0, reason: 'Flutter entry point' },
  { pattern: /\/lib\/screens?\/.*\.dart$/, framework: 'flutter', multiplier: 2.5, reason: 'Flutter screen' },
  { pattern: /\/lib\/pages?\/.*\.dart$/, framework: 'flutter', multiplier: 2.5, reason: 'Flutter page' },

  // ── Elixir ──
  { pattern: /\/controllers\/.*_controller\.ex$/, framework: 'phoenix', multiplier: 3.0, reason: 'Phoenix Controller' },
  { pattern: /\/router\.ex$/, framework: 'phoenix', multiplier: 3.0, reason: 'Phoenix Router' },
];

/**
 * Detect framework from file path.
 */
export function detectFrameworkFromPath(filePath: string): FrameworkHint | null {
  for (const rule of PATH_FRAMEWORK_RULES) {
    if (rule.pattern.test(filePath)) {
      return { framework: rule.framework, entryPointMultiplier: rule.multiplier, reason: rule.reason };
    }
  }
  return null;
}

/**
 * Detect framework and extract routes from the codebase.
 */
export function detectFramework(
  db: Database.Database,
  repo: string,
  repoPath?: string,
  sourceByFile?: ReadonlyMap<string, string>,
  indexedSymbols?: readonly FrameworkSymbolRecord[],
): FrameworkDetectionResult {
  const routes: DetectedRoute[] = [];
  const hints: FrameworkHint[] = [];
  const frameworkCounts = new Map<string, number>();

  // ── Phase 1: Path-based framework detection on ALL files ──────────────
  const allFiles = indexedSymbols
    ? [...new Set(
      indexedSymbols
        .filter((symbol) => symbol.kind !== 'folder')
        .map((symbol) => symbol.file_path),
    )].map((file_path) => ({ file_path }))
    : db.prepare(`
        SELECT DISTINCT file_path FROM symbols WHERE repo = ? AND kind NOT IN ('folder')
      `).all(repo) as Array<{ file_path: string }>;

  for (const file of allFiles) {
    const hint = detectFrameworkFromPath(file.file_path);
    if (hint) {
      hints.push(hint);
      frameworkCounts.set(hint.framework, (frameworkCounts.get(hint.framework) ?? 0) + 1);
    }
  }

  // Determine primary framework
  let detectedFramework: string | null = null;
  let maxCount = 0;
  for (const [fw, count] of frameworkCounts) {
    if (count > maxCount) { maxCount = count; detectedFramework = fw; }
  }

  // ── Phase 2: Content-based route extraction ───────────────────────────

  if (repoPath) {
    const exactHandler = indexedSymbols ? null : db.prepare(`
        SELECT id, name, start_line FROM symbols
        WHERE repo = ? AND file_path = ? AND name = ?
          AND kind IN ('function', 'method')
        ORDER BY (end_line - start_line) ASC
        LIMIT 1
      `);
    const containingHandler = indexedSymbols ? null : db.prepare(`
        SELECT id, name, start_line FROM symbols
        WHERE repo = ? AND file_path = ? AND start_line <= ? AND end_line >= ?
          AND kind IN ('function', 'method')
        ORDER BY (end_line - start_line) ASC
        LIMIT 1
      `);
    const handlersByFile = new Map<string, FrameworkSymbolRecord[]>();
    if (indexedSymbols) {
      for (const symbol of indexedSymbols) {
        if (symbol.kind !== 'function' && symbol.kind !== 'method') continue;
        const handlers = handlersByFile.get(symbol.file_path);
        if (handlers) handlers.push(symbol);
        else handlersByFile.set(symbol.file_path, [symbol]);
      }
    }
    const selectHandler = (
      filePath: string,
      name?: string,
      line?: number,
    ): { id: string; name: string; start_line: number } | undefined => {
      let best: FrameworkSymbolRecord | undefined;
      let bestSpan = Number.POSITIVE_INFINITY;
      for (const candidate of handlersByFile.get(filePath) ?? []) {
        if (name !== undefined && candidate.name !== name) continue;
        if (
          line !== undefined
          && (candidate.start_line > line || candidate.end_line < line)
        ) {
          continue;
        }
        const span = candidate.end_line - candidate.start_line;
        if (span < bestSpan) {
          best = candidate;
          bestSpan = span;
        }
      }
      return best && {
        id: best.id,
        name: best.name,
        start_line: best.start_line,
      };
    };
    const routeRegex = /\b(?:app|router|server|fastify|api)\.(get|post|put|delete|patch|all|use)\s*\(\s*(['"`])([^'"`]*?)\2/g;
    const routeCandidateRegex = /\b(?:app|router|server|fastify|api)\.(?:get|post|put|delete|patch|all|use)\s*\(/;
    const jsFilePattern = /\.[cm]?[jt]sx?$/;
    const root = resolve(repoPath);

    for (const file of allFiles) {
      if (!jsFilePattern.test(file.file_path) || isTestSource(file.file_path)) continue;
      const fullPath = resolve(isAbsolute(file.file_path) ? file.file_path : join(root, file.file_path));
      const relativePath = relative(root, fullPath);
      if (relativePath.startsWith('..') || isAbsolute(relativePath)) continue;

      let source: string;
      const cachedSource = sourceByFile?.get(file.file_path);
      if (cachedSource !== undefined) {
        source = cachedSource;
      } else {
        try {
          source = readFileSync(fullPath, 'utf-8');
        } catch {
          continue;
        }
      }
      if (!routeCandidateRegex.test(source)) continue;
      const searchableSource = stripJavaScriptComments(source);

      let match: RegExpExecArray | null;
      let currentLine = 1;
      let lineScanIndex = 0;
      while ((match = routeRegex.exec(searchableSource)) !== null) {
        const method = match[1].toUpperCase();
        const path = match[3];
        let newline = source.indexOf('\n', lineScanIndex);
        while (newline !== -1 && newline < match.index) {
          currentLine++;
          lineScanIndex = newline + 1;
          newline = source.indexOf('\n', lineScanIndex);
        }
        const line = currentLine;
        const routeHandlerName = `${method} ${path}`;
        const suffix = searchableSource.slice(routeRegex.lastIndex, routeRegex.lastIndex + 300);
        const namedHandler = /^\s*,\s*([A-Za-z_$][\w$]*)/.exec(suffix)?.[1];
        const inlineHandler = indexedSymbols
          ? selectHandler(file.file_path, routeHandlerName)
          : exactHandler!.get(repo, file.file_path, routeHandlerName) as
            | { id: string; name: string; start_line: number }
            | undefined;
        if (!inlineHandler && !/^\s*,/.test(suffix)) continue;

        const handler = (
          inlineHandler
          ?? (namedHandler
            ? indexedSymbols
              ? selectHandler(file.file_path, namedHandler)
              : exactHandler!.get(repo, file.file_path, namedHandler)
            : undefined)
          ?? (indexedSymbols
            ? selectHandler(file.file_path, undefined, line)
            : containingHandler!.get(repo, file.file_path, line, line))
        ) as { id: string; name: string; start_line: number } | undefined;
        if (!handler) continue;

        if (!detectedFramework) detectedFramework = 'express';
        routes.push({
          path,
          method,
          handlerId: handler.id,
          handlerName: handler.name,
          filePath: file.file_path,
          framework: 'express',
          line,
        });
      }
    }
  }

  // Express/Fastify/Hono routes: app.get('/path', handler)
  const jsRouteSymbols = indexedSymbols
    ? indexedSymbols.filter((symbol) => {
      const content = symbol.content;
      return content !== null && [
        'app.get(', 'app.post(', 'router.get(', 'router.post(',
        'app.put(', 'app.delete(', 'app.patch(', 'app.use(', 'app.all(',
        'router.put(', 'router.delete(',
      ].some((needle) => content.includes(needle));
    }) as Array<FrameworkSymbolRecord & { content: string }>
    : db.prepare(`
        SELECT id, name, kind, file_path, start_line, content FROM symbols
        WHERE repo = ? AND content IS NOT NULL
          AND (content LIKE '%app.get(%' OR content LIKE '%app.post(%'
            OR content LIKE '%router.get(%' OR content LIKE '%router.post(%'
            OR content LIKE '%app.put(%' OR content LIKE '%app.delete(%'
            OR content LIKE '%app.patch(%' OR content LIKE '%app.use(%'
            OR content LIKE '%app.all(%'
            OR content LIKE '%router.put(%' OR content LIKE '%router.delete(%')
      `).all(repo) as Array<FrameworkSymbolRecord & { content: string }>;

  const expressRouteRegex = /(?:app|router)\.(get|post|put|delete|patch|all|use)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  if (!repoPath) {
    for (const sym of jsRouteSymbols) {
      if (!sym.content || isTestSource(sym.file_path)) continue;
      let match;
      while ((match = expressRouteRegex.exec(sym.content)) !== null) {
        if (!detectedFramework) detectedFramework = 'express';
        routes.push({
          path: match[2], method: match[1].toUpperCase(),
          handlerId: sym.id, handlerName: sym.name,
          filePath: sym.file_path, framework: 'express', line: sym.start_line,
        });
      }
    }
  }

  // Next.js App Router routes
  const nextRouteFiles = indexedSymbols
    ? indexedSymbols.filter((symbol) =>
      symbol.is_exported === 1
      && /\/(?:route\.(?:ts|js)|page\.(?:tsx|ts|jsx|js))$/.test(symbol.file_path)
      && (symbol.kind === 'function' || symbol.kind === 'variable')
      && ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'default']
        .includes(symbol.name)
    )
    : db.prepare(`
        SELECT id, name, kind, file_path, start_line FROM symbols
        WHERE repo = ? AND is_exported = 1
          AND (file_path LIKE '%/route.ts' OR file_path LIKE '%/route.js'
            OR file_path LIKE '%/page.tsx' OR file_path LIKE '%/page.ts'
            OR file_path LIKE '%/page.jsx' OR file_path LIKE '%/page.js')
          AND kind IN ('function', 'variable')
          AND name IN ('GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'default')
      `).all(repo) as FrameworkSymbolRecord[];

  for (const sym of nextRouteFiles) {
    if (!detectedFramework) detectedFramework = 'nextjs';
    let routePath = sym.file_path
      .replace(/^(src\/)?app/, '')
      .replace(/\/(route|page)\.(ts|tsx|js|jsx)$/, '')
      .replace(/\/\[([^\]]+)\]/g, '/:$1')
      || '/';
    routes.push({
      path: routePath,
      method: sym.name === 'default' ? 'PAGE' : sym.name.toUpperCase(),
      handlerId: sym.id, handlerName: sym.name,
      filePath: sym.file_path, framework: 'nextjs', line: sym.start_line,
    });
  }

  // Python decorator routes: @app.route('/path'), @app.get('/path')
  const pyDecorators = indexedSymbols
    ? indexedSymbols.filter((symbol) =>
      symbol.kind === 'function'
      && symbol.content !== null
      && ['@app.', '@router.', '@blueprint.', '@api_view']
        .some((needle) => symbol.content!.includes(needle))
    ) as Array<FrameworkSymbolRecord & { content: string }>
    : db.prepare(`
        SELECT id, name, kind, file_path, start_line, content FROM symbols
        WHERE repo = ? AND kind = 'function' AND content IS NOT NULL
          AND (content LIKE '%@app.%' OR content LIKE '%@router.%' OR content LIKE '%@blueprint.%'
            OR content LIKE '%@api_view%')
      `).all(repo) as Array<FrameworkSymbolRecord & { content: string }>;

  const pyRouteRegex = /@(?:app|router|blueprint)\.((?:get|post|put|delete|patch|route))\s*\(\s*['"]([^'"]+)['"]/g;
  for (const sym of pyDecorators) {
    let match;
    while ((match = pyRouteRegex.exec(sym.content)) !== null) {
      if (!detectedFramework) detectedFramework = 'fastapi';
      routes.push({
        path: match[2],
        method: match[1] === 'route' ? 'ALL' : match[1].toUpperCase(),
        handlerId: sym.id, handlerName: sym.name,
        filePath: sym.file_path,
        framework: sym.content.includes('Flask') ? 'flask' : 'fastapi',
        line: sym.start_line,
      });
    }
  }

  // Spring Boot annotation routes: @GetMapping("/path"), @RequestMapping
  const springSymbols = indexedSymbols
    ? indexedSymbols.filter((symbol) =>
      (symbol.kind === 'function' || symbol.kind === 'method')
      && symbol.content !== null
      && [
        '@GetMapping', '@PostMapping', '@PutMapping', '@DeleteMapping',
        '@RequestMapping', '@PatchMapping',
      ].some((needle) => symbol.content!.includes(needle))
    ) as Array<FrameworkSymbolRecord & { content: string }>
    : db.prepare(`
        SELECT id, name, kind, file_path, start_line, content FROM symbols
        WHERE repo = ? AND kind IN ('function', 'method') AND content IS NOT NULL
          AND (content LIKE '%@GetMapping%' OR content LIKE '%@PostMapping%'
            OR content LIKE '%@PutMapping%' OR content LIKE '%@DeleteMapping%'
            OR content LIKE '%@RequestMapping%' OR content LIKE '%@PatchMapping%')
      `).all(repo) as Array<FrameworkSymbolRecord & { content: string }>;

  const springRegex = /@(Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:value\s*=\s*)?['"]([^'"]+)['"]/g;
  for (const sym of springSymbols) {
    let match;
    while ((match = springRegex.exec(sym.content)) !== null) {
      if (!detectedFramework) detectedFramework = 'spring';
      const method = match[1] === 'Request' ? 'ALL' : match[1].toUpperCase();
      routes.push({
        path: match[2], method,
        handlerId: sym.id, handlerName: sym.name,
        filePath: sym.file_path, framework: 'spring', line: sym.start_line,
      });
    }
  }

  // Go HTTP routes: http.HandleFunc("/path", handler), r.GET("/path", handler)
  const goRouteSymbols = indexedSymbols
    ? indexedSymbols.filter((symbol) =>
      symbol.content !== null
      && ['HandleFunc(', 'Handle(', '.GET(', '.POST(', '.PUT(', '.DELETE(']
        .some((needle) => symbol.content!.includes(needle))
    ) as Array<FrameworkSymbolRecord & { content: string }>
    : db.prepare(`
        SELECT id, name, kind, file_path, start_line, content FROM symbols
        WHERE repo = ? AND content IS NOT NULL
          AND (content LIKE '%HandleFunc(%' OR content LIKE '%Handle(%'
            OR content LIKE '%.GET(%' OR content LIKE '%.POST(%'
            OR content LIKE '%.PUT(%' OR content LIKE '%.DELETE(%')
      `).all(repo) as Array<FrameworkSymbolRecord & { content: string }>;

  const goRouteRegex = /(?:HandleFunc|Handle|\.(?:GET|POST|PUT|DELETE|PATCH))\s*\(\s*["']([^"']+)["']/g;
  for (const sym of goRouteSymbols) {
    let match;
    while ((match = goRouteRegex.exec(sym.content)) !== null) {
      if (!detectedFramework) detectedFramework = 'go-http';
      routes.push({
        path: match[1], method: 'ALL',
        handlerId: sym.id, handlerName: sym.name,
        filePath: sym.file_path, framework: 'go-http', line: sym.start_line,
      });
    }
  }

  // Laravel routes: Route::get('/path', [Controller, 'method'])
  const laravelSymbols = indexedSymbols
    ? indexedSymbols.filter((symbol) =>
      symbol.content !== null
      && [
        'Route::get(', 'Route::post(', 'Route::put(', 'Route::delete(',
        'Route::resource(', 'Route::apiResource(',
      ].some((needle) => symbol.content!.includes(needle))
    ) as Array<FrameworkSymbolRecord & { content: string }>
    : db.prepare(`
        SELECT id, name, kind, file_path, start_line, content FROM symbols
        WHERE repo = ? AND content IS NOT NULL
          AND (content LIKE '%Route::get(%' OR content LIKE '%Route::post(%'
            OR content LIKE '%Route::put(%' OR content LIKE '%Route::delete(%'
            OR content LIKE '%Route::resource(%' OR content LIKE '%Route::apiResource(%')
      `).all(repo) as Array<FrameworkSymbolRecord & { content: string }>;

  const laravelRegex = /Route::(get|post|put|delete|patch|resource|apiResource)\s*\(\s*['"]([^'"]+)['"]/g;
  for (const sym of laravelSymbols) {
    let match;
    while ((match = laravelRegex.exec(sym.content)) !== null) {
      if (!detectedFramework) detectedFramework = 'laravel';
      routes.push({
        path: match[2],
        method: match[1] === 'resource' || match[1] === 'apiResource' ? 'RESOURCE' : match[1].toUpperCase(),
        handlerId: sym.id, handlerName: sym.name,
        filePath: sym.file_path, framework: 'laravel', line: sym.start_line,
      });
    }
  }

  const uniqueRoutes = [
    ...new Map(
      routes.map((route) => [
        `${route.filePath}:${route.method}:${route.path}`,
        route,
      ]),
    ).values(),
  ];

  return { framework: detectedFramework, routes: uniqueRoutes, hints };
}

/**
 * Store detected routes as symbols and create HANDLES_ROUTE edges.
 */
export function storeRoutes(db: Database.Database, repo: string, routes: DetectedRoute[]): number {
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO symbol_refs (repo, source_id, target_id, type, confidence, resolution_tier)
    VALUES (?, ?, ?, 'handles_route', 1.0, 0)
  `);
  const insertSymbol = db.prepare(`
    INSERT OR IGNORE INTO symbols (id, repo, file_path, name, kind, start_line, end_line, is_exported, parameter_count, is_async, content, indexed_at)
    VALUES (?, ?, ?, ?, 'route', ?, ?, 1, 0, 0, ?, ?)
  `);

  let count = 0;
  const now = Math.floor(Date.now() / 1000);

  db.transaction(() => {
    for (const route of routes) {
      const routeId = `${route.filePath}:route:${route.method}:${route.path}`;
      insertSymbol.run(routeId, repo, route.filePath, `${route.method} ${route.path}`,
        route.line, route.line, `${route.framework} route: ${route.method} ${route.path}`, now);
      insertStmt.run(repo, route.handlerId, routeId);
      count++;
    }
  })();

  return count;
}
