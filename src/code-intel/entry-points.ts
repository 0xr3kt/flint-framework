/**
 * Entry point scoring — identifies likely entry points and scores them.
 * Ports GitNexus's 13-language pattern matching with framework multipliers.
 */
import { detectFrameworkFromPath } from './framework.js';

export interface EntryPointScore {
  symbolId: string;
  name: string;
  filePath: string;
  score: number;
  reasons: string[];
}

// ── Universal entry point patterns ──────────────────────────────────────────

const UNIVERSAL_ENTRY: RegExp[] = [
  /^main$/i, /^init$/i, /^bootstrap$/i, /^start$/i, /^run$/i,
  /^setup$/i, /^configure$/i, /^register$/i,
  /^handle[A-Z]/, /^on[A-Z]/, /Handler$/, /Controller$/,
  /^process[A-Z]/, /^execute[A-Z]/, /^perform[A-Z]/, /^dispatch[A-Z]/,
  /^trigger[A-Z]/, /^fire[A-Z]/, /^emit[A-Z]/,
  /Middleware$/, /^middleware$/,
];

// ── Utility patterns (penalty) ──────────────────────────────────────────────

const UTILITY_PATTERNS: RegExp[] = [
  /^get[A-Z]/, /^set[A-Z]/, /^is[A-Z]/, /^has[A-Z]/,
  /^format/, /^parse/, /^validate/, /^convert/, /^transform/,
  /^filter$/, /^map$/, /^reduce$/, /^sort$/,
  /^toString$/, /^valueOf$/, /^equals$/, /^compareTo$/,
  /^clone$/, /^copy$/, /^merge$/, /^assign$/,
  /Helper$/, /Util$/, /Utils$/, /^_/,
];

// ── Language-specific entry point patterns ───────────────────────────────────

const LANG_PATTERNS: Record<string, RegExp[]> = {
  // JavaScript/TypeScript
  typescript: [/^use[A-Z]/, /^render$/, /^App$/, /^createServer$/, /^listen$/],
  javascript: [/^use[A-Z]/, /^render$/, /^App$/, /^createServer$/, /^listen$/],

  // Python
  python: [
    /^app$/, /^get_/, /^post_/, /^put_/, /^delete_/,
    /^api_/, /^view_/, /^test_/, /^command$/,
    /^cli$/, /^celery_/, /^task_/,
  ],

  // Java
  java: [
    /^do[A-Z]/, /^create[A-Z]/, /^build[A-Z]/,
    /^service$/, /^execute$/, /^invoke$/,
    /^schedule[A-Z]/, /^listen[A-Z]/,
  ],

  // Kotlin
  kotlin: [
    /^onCreate$/, /^onStart$/, /^onResume$/, /^onPause$/,
    /^onDestroy$/, /^onBind$/, /^onReceive$/,
    /ViewModel$/, /^launch$/, /^suspend$/,
  ],

  // C#
  c_sharp: [
    /^Configure[A-Z]/, /^Map[A-Z]/, /Async$/,
    /^Action$/, /^Index$/, /^Create$/, /^Edit$/, /^Delete$/,
    /^OnGet$/, /^OnPost$/,
  ],

  // Go
  go: [
    /^New[A-Z]/, /^Handle/, /^Serve/,
    /^Test[A-Z]/, /^Benchmark[A-Z]/,
    /^init$/, /^main$/,
  ],

  // Rust
  rust: [
    /^handle_/, /_handler$/, /^spawn$/,
    /^route_/, /^middleware_/,
    /^async_/, /^tokio_/,
  ],

  // C/C++
  c: [
    /^main$/, /^init_/, /^setup_/, /^teardown_/,
    /^signal_handler/, /^callback_/, /^event_/,
    /^thread_/, /^timer_/, /^interrupt_/,
    /^ioctl/, /^syscall_/, /^driver_/,
  ],
  cpp: [
    /^main$/, /^init_/, /^setup_/, /^teardown_/,
    /^on[A-Z]/, /^slot[A-Z]/, /^signal[A-Z]/,
    /^operator/, /^friend$/,
  ],

  // Swift
  swift: [
    /^viewDidLoad$/, /^viewWillAppear$/, /^viewDidAppear$/,
    /^body$/, /^scene$/, /^application$/,
    /^didFinishLaunching/, /^willResign/,
  ],

  // PHP
  php: [
    /^index$/, /^store$/, /^show$/, /^update$/, /^destroy$/,
    /^__construct$/, /^handle$/, /^boot$/,
    /^register$/, /^fire$/, /^dispatch$/,
  ],

  // Ruby
  ruby: [
    /^call$/, /^perform$/, /^execute$/,
    /^index$/, /^show$/, /^create$/, /^update$/, /^destroy$/,
    /^initialize$/, /^configure$/,
  ],
};

// ── Test file detection ─────────────────────────────────────────────────────

const TEST_PATTERNS: RegExp[] = [
  /\.test\.[tj]sx?$/, /\.spec\.[tj]sx?$/, /__tests__\//,
  /\/test\//, /\/tests\//, /_test\.py$/, /test_.*\.py$/,
  /_test\.go$/, /Test\.java$/, /Spec\.java$/,
  /_test\.rs$/, /_spec\.rb$/, /Test\.php$/, /Tests\.cs$/,
];

function isTestFile(filePath: string): boolean {
  return TEST_PATTERNS.some(p => p.test(filePath));
}

/**
 * Score a symbol as an entry point.
 * Higher score = more likely an entry point.
 */
export function scoreEntryPoint(
  name: string,
  filePath: string,
  kind: string,
  isExported: boolean,
  callerCount: number,
  calleeCount: number,
  language: string | null,
): EntryPointScore {
  let score = 0;
  const reasons: string[] = [];

  // Test file penalty
  if (isTestFile(filePath)) {
    return { symbolId: '', name, filePath, score: -1, reasons: ['test file'] };
  }

  // ── Call ratio ──
  if (callerCount === 0 && calleeCount > 0) {
    score += 5;
    reasons.push('uncalled function with callees');
  } else if (callerCount > 0) {
    const ratio = calleeCount / callerCount;
    score += Math.min(ratio, 3);
    if (ratio > 1) reasons.push(`high callee/caller ratio (${ratio.toFixed(1)})`);
  }

  // ── Export bonus ──
  if (isExported) {
    score *= 2;
    reasons.push('exported');
  }

  // ── Universal patterns ──
  for (const pattern of UNIVERSAL_ENTRY) {
    if (pattern.test(name)) {
      score += 2;
      reasons.push(`universal pattern: ${pattern.source}`);
      break;
    }
  }

  // ── Language-specific patterns ──
  if (language) {
    const langPatterns = LANG_PATTERNS[language];
    if (langPatterns) {
      for (const pattern of langPatterns) {
        if (pattern.test(name)) {
          score += 1.5;
          reasons.push(`${language} pattern: ${pattern.source}`);
          break;
        }
      }
    }
  }

  // ── Framework multiplier ──
  const hint = detectFrameworkFromPath(filePath);
  if (hint) {
    score *= hint.entryPointMultiplier;
    reasons.push(`${hint.framework}: ${hint.reason} (${hint.entryPointMultiplier}x)`);
  }

  // ── Utility penalty ──
  for (const pattern of UTILITY_PATTERNS) {
    if (pattern.test(name)) {
      score *= 0.3;
      reasons.push(`utility penalty: ${pattern.source}`);
      break;
    }
  }

  // ── Kind bonus ──
  if (kind === 'method' && name === 'constructor') score *= 0.5;

  return { symbolId: '', name, filePath, score, reasons };
}
