#!/usr/bin/env node
import { Command } from 'commander';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const program = new Command();
program
  .name('devsync')
  .description('Local-first MCP server for dev team awareness')
  .version('0.1.0');

// ── Helpers ──────────────────────────────────────────────────────────────────

function getRepo(): string {
  try {
    const { readConfig } = require('../init/config.js');
    return readConfig().repo;
  } catch {
    const { detectGitRepo } = require('../init/config.js');
    const detected = detectGitRepo();
    if (!detected) {
      console.error('Not in a DevSync-initialized repo. Run: devsync init');
      process.exit(1);
    }
    return detected.repo;
  }
}

function getCurrentBranch(): string | null {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function fmtAge(seconds: number | null): string {
  if (seconds === null) return 'unknown';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ago`;
}

function fmtScore(score: number): string {
  if (score >= 0.8) return 'active';
  if (score >= 0.4) return 'slowing';
  return 'stale';
}

function dataAgeWarning(seconds: number | null): void {
  if (seconds === null || seconds < 1800) return;
  const mins = Math.floor(seconds / 60);
  console.log(`\x1b[33m⚠  Data is ${mins}m old — run: devsync sync\x1b[0m`);
}

function parseFiles(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return []; }
  }
  return [];
}

function severityColor(s: string): string {
  if (s === 'critical') return `\x1b[31m${s.toUpperCase()}\x1b[0m`;
  if (s === 'high') return `\x1b[33m${s.toUpperCase()}\x1b[0m`;
  if (s === 'medium') return `\x1b[33m${s}\x1b[0m`;
  return `\x1b[90m${s}\x1b[0m`;
}

// ── init ─────────────────────────────────────────────────────────────────────
program
  .command('init')
  .description('Initialize DevSync in the current repository')
  .action(async () => {
    const { runInitWizard } = await import('../init/wizard.js');
    await runInitWizard();
  });

// ── start ────────────────────────────────────────────────────────────────────
program
  .command('start')
  .description('Start DevSync — daemon + code indexing + web dashboard')
  .option('-p, --port <port>', 'Web dashboard port', '7391')
  .option('--no-browser', 'Don\'t open the browser automatically')
  .option('--no-index', 'Skip code intelligence indexing')
  .action(async (opts) => {
    const ora = (await import('ora')).default;
    const chalk = (await import('chalk')).default;

    // Check if initialized
    const configPath = join(process.cwd(), '.devsync', 'config.json');
    if (!existsSync(configPath)) {
      console.log(chalk.yellow('\n  DevSync not initialized in this directory.\n'));
      console.log('  Run: devsync init\n');
      process.exit(1);
    }

    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { repo: string };
    const repo = config.repo;
    const port = parseInt(opts.port);

    console.log(`\n  ${chalk.cyan('⚡')} ${chalk.bold('DevSync')} — ${chalk.dim(repo)}\n`);

    // Check GitHub token status
    const tokenPath = join(homedir(), '.devsync', '.env');
    const hasToken = existsSync(tokenPath) && readFileSync(tokenPath, 'utf-8').includes('GITHUB_TOKEN');
    if (hasToken) {
      console.log(`  ${chalk.green('✓')} GitHub token found — team sync enabled`);
    } else {
      console.log(`  ${chalk.dim('○')} No GitHub token — team sync disabled ${chalk.dim('(run devsync init to add)')}`);
    }

    // Step 1: Start daemon
    const daemonSpinner = ora('Starting daemon...').start();
    try {
      const { startDaemon } = await import('../daemon/index.js');
      // Start daemon in background (non-blocking)
      startDaemon().catch((err) => {
        console.error('Daemon error:', err instanceof Error ? err.message : err);
      });
      // Wait briefly for socket to be ready
      await new Promise(r => setTimeout(r, 1000));
      daemonSpinner.succeed('Daemon running');
    } catch (err) {
      daemonSpinner.fail(`Daemon failed: ${err instanceof Error ? err.message : err}`);
    }

    // Step 2: Code intelligence indexing
    if (opts.index !== false) {
      const indexSpinner = ora('Indexing code intelligence...').start();
      try {
        const { getDb } = await import('../db/index.js');
        const { fullIndex } = await import('../code-intel/index.js');
        const db = getDb();
        const result = await fullIndex(db, repo, process.cwd());
        indexSpinner.succeed(`Indexed ${result.symbolCount} symbols, ${result.refCount} edges (${(result.durationMs / 1000).toFixed(1)}s)`);
      } catch (err) {
        indexSpinner.warn(`Code indexing skipped: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Step 3: Start web server (non-blocking — it runs forever)
    const webSpinner = ora('Starting web dashboard...').start();
    try {
      const { startWebServer } = await import('../web/server/index.js');
      // Don't await — startWebServer never resolves (keeps server alive)
      startWebServer({ port }).catch((err) => {
        console.error('Web server error:', err instanceof Error ? err.message : err);
      });
      // Give the server a moment to bind the port
      await new Promise(r => setTimeout(r, 500));
      webSpinner.succeed(`Web dashboard at ${chalk.cyan(`http://localhost:${port}`)}`);
    } catch (err) {
      webSpinner.fail(`Web server failed: ${err instanceof Error ? err.message : err}`);
    }

    console.log(`\n  ${chalk.green('Ready!')} Open ${chalk.cyan(`http://localhost:${port}`)} in your browser.`);
    console.log(chalk.dim('  Press Ctrl+C to stop.\n'));

    // Keep the process alive
    await new Promise(() => {});
  });

// ── status ───────────────────────────────────────────────────────────────────
program
  .command('status')
  .description('Show daemon status and data freshness')
  .action(async () => {
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('get_status', {}) as any;
      console.log(`DevSync v${result.version}`);
      console.log(`Daemon:    running (up ${Math.floor(result.uptime_seconds / 60)}m)`);
      console.log(`Sync:      ${result.sync_complete ? '✓ complete' : '⟳ in progress'}`);
      if (result.data_age_seconds !== null) {
        const age = fmtAge(result.data_age_seconds);
        const warn = result.data_age_seconds > 1800 ? ' \x1b[33m(stale)\x1b[0m' : '';
        console.log(`Last sync: ${age}${warn}`);
      } else {
        console.log(`Last sync: never`);
      }
      console.log(`Polling:   every ${result.poll_interval_seconds}s`);
      if (result.consecutive_failures > 0) {
        console.log(`Failures:  \x1b[33m${result.consecutive_failures} consecutive (backing off)\x1b[0m`);
      }
      if (result.rate_limit) {
        const resetMin = Math.floor((result.rate_limit.reset_at - Math.floor(Date.now() / 1000)) / 60);
        console.log(`GH API:    ${result.rate_limit.remaining} req remaining (resets in ${resetMin}m)`);
      } else {
        console.log(`GH API:    no data yet`);
      }
      console.log(`DB:        ${result.db_path}`);
    } catch {
      console.log('Daemon is not running. Start it with: devsync start');
    }
  });

// ── who ──────────────────────────────────────────────────────────────────────
program
  .command('who <file>')
  .description('Show who is currently working on a file')
  .option('--json', 'Output raw JSON')
  .action(async (file: string, opts: { json?: boolean }) => {
    const repo = getRepo();
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('who_is_on', { repo, file }) as any;
      if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }
      if (result.entries.length === 0) {
        console.log(`\x1b[90m${file}\x1b[0m`);
        console.log('  No open PRs touching this file.');
        return;
      }
      console.log(`\x1b[1m${file}\x1b[0m\n`);
      console.log('  Open PRs:');
      for (const e of result.entries) {
        const age = fmtAge(Math.floor(Date.now() / 1000) - e.updated_at);
        const delta = `+${e.additions}/-${e.deletions}`;
        console.log(`    PR #${e.pr_number.toString().padEnd(5)} @${e.author_login.padEnd(16)} ${e.branch.padEnd(35)} ${delta.padEnd(12)} ${age}`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// ── conflicts ────────────────────────────────────────────────────────────────
program
  .command('conflicts')
  .description('Show detected conflicts across the team')
  .option('--mine', 'Only show conflicts involving your current branch')
  .option('--detail', 'Show shared files for each conflict')
  .option('--json', 'Output raw JSON')
  .action(async (opts: { mine?: boolean; detail?: boolean; json?: boolean }) => {
    const repo = getRepo();
    const currentBranch = getCurrentBranch();
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('get_conflicts', { repo }) as any;
      let conflicts = result.conflicts;
      if (opts.mine && currentBranch) {
        conflicts = conflicts.filter((c: any) => c.branch_a === currentBranch || c.branch_b === currentBranch);
      }
      if (opts.json) { console.log(JSON.stringify(conflicts, null, 2)); return; }
      if (conflicts.length === 0) {
        console.log(opts.mine ? `\x1b[32m✓\x1b[0m No conflicts for branch: ${currentBranch}` : '\x1b[32m✓\x1b[0m No conflicts detected');
        return;
      }
      console.log(`\x1b[1m${conflicts.length} conflict${conflicts.length !== 1 ? 's' : ''} detected\x1b[0m\n`);
      for (const c of conflicts) {
        console.log(`  ${severityColor(c.severity).padEnd(20)}  @${c.author_a.padEnd(14)} PR #${c.pr_number_a}  ↔  @${c.author_b.padEnd(14)} PR #${c.pr_number_b}`);
        console.log(`  \x1b[90m${c.branch_a}\x1b[0m  vs  \x1b[90m${c.branch_b}\x1b[0m\n`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// ── prs ──────────────────────────────────────────────────────────────────────
program
  .command('prs')
  .description('List all open PRs for this repo')
  .option('--json', 'Output raw JSON')
  .action(async (opts: { json?: boolean }) => {
    const repo = getRepo();
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('get_prs', { repo }) as any;
      if (opts.json) { console.log(JSON.stringify(result.prs, null, 2)); return; }
      if (result.prs.length === 0) { console.log('No open PRs found.'); return; }
      const active = result.prs.filter((p: any) => p.is_stale === 0);
      const stale = result.prs.filter((p: any) => p.is_stale === 1);
      if (active.length > 0) {
        console.log(`\x1b[1mActive PRs (${active.length})\x1b[0m\n`);
        for (const p of active) {
          const age = p.last_commit_at ? fmtAge(Math.floor(Date.now() / 1000) - p.last_commit_at) : 'unknown';
          console.log(`  #${p.pr_number.toString().padEnd(5)} @${p.author_login.padEnd(14)} ${fmtScore(p.activity_score).padEnd(8)} ${p.head_branch.padEnd(36)} ${age}`);
          console.log(`         \x1b[90m${p.title}\x1b[0m`);
        }
      }
      if (stale.length > 0) {
        console.log(`\n\x1b[90mStale PRs (${stale.length})\x1b[0m`);
        for (const p of stale) {
          const age = p.last_commit_at ? fmtAge(Math.floor(Date.now() / 1000) - p.last_commit_at) : 'unknown';
          console.log(`  \x1b[90m#${p.pr_number.toString().padEnd(5)} @${p.author_login.padEnd(14)} ${p.head_branch.padEnd(36)} ${age}\x1b[0m`);
        }
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// ── sync ─────────────────────────────────────────────────────────────────────
program
  .command('sync')
  .description('Force an immediate sync with GitHub')
  .action(async () => {
    const repo = getRepo();
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const t0 = Date.now();
      process.stdout.write('Syncing...');
      await sendToDaemon('trigger_sync', { repo });
      await new Promise(r => setTimeout(r, 3000));
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      process.stdout.write(`\r\x1b[32m✓\x1b[0m Sync triggered (${elapsed}s)\n`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// ── log ──────────────────────────────────────────────────────────────────────
program
  .command('log <title>')
  .description('Log a team decision')
  .option('-t, --type <type>', 'Decision type', 'architecture')
  .option('-b, --body <body>', 'Decision body/rationale')
  .option('-f, --files <files>', 'Comma-separated list of relevant files')
  .action(async (title: string, opts: { type: string; body?: string; files?: string }) => {
    const { writeDecision } = await import('../decisions/writer.js');
    try {
      let author = 'unknown';
      try { author = execSync('git config user.name', { encoding: 'utf-8' }).trim(); } catch {}
      const body = opts.body ?? title;
      const files = opts.files ? opts.files.split(',').map(f => f.trim()) : undefined;
      const filePath = writeDecision({ type: opts.type as any, title, body, author, context: files ? { files } : undefined });
      console.log(`\x1b[32m✓\x1b[0m Decision logged`);
      console.log(`  ${filePath}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// ── mcp ──────────────────────────────────────────────────────────────────────
program
  .command('mcp')
  .description('Start the MCP server (used by AI IDEs — connects via stdio)')
  .action(async () => {
    const { startMcpServer } = await import('../mcp/server.js');
    await startMcpServer();
  });

// ── web ──────────────────────────────────────────────────────────────────────
program
  .command('web')
  .description('Open the web dashboard (without daemon)')
  .option('-p, --port <port>', 'Port to listen on', '7391')
  .action(async (opts: { port: string }) => {
    const { startWebServer } = await import('../web/server/index.js');
    await startWebServer({ port: parseInt(opts.port) });
  });

// ── daemon ───────────────────────────────────────────────────────────────────
const daemonCmd = program
  .command('daemon')
  .description('Manage the DevSync daemon');

daemonCmd
  .command('start')
  .description('Start the daemon in the foreground')
  .action(async () => {
    const { startDaemon } = await import('../daemon/index.js');
    await startDaemon();
  });

daemonCmd
  .command('stop')
  .description('Stop the running daemon')
  .action(async () => {
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      await sendToDaemon('ping', {});
      const lockFile = join(homedir(), '.devsync', 'server.lock');
      if (existsSync(lockFile)) {
        const pid = parseInt(readFileSync(lockFile, 'utf-8').trim());
        if (!isNaN(pid)) {
          process.kill(pid, 'SIGTERM');
          console.log(`Daemon stopped (PID ${pid})`);
        }
      }
    } catch {
      console.log('Daemon is not running.');
    }
  });

// ── stop (top-level) ─────────────────────────────────────────────────────────
program
  .command('stop')
  .description('Stop DevSync (daemon + web server)')
  .action(async () => {
    const lockFile = join(homedir(), '.devsync', 'server.lock');
    if (existsSync(lockFile)) {
      const pid = parseInt(readFileSync(lockFile, 'utf-8').trim());
      if (!isNaN(pid)) {
        try {
          process.kill(pid, 'SIGTERM');
          console.log(`DevSync stopped (PID ${pid})`);
        } catch {
          console.log('Process not found — cleaning up lock file.');
        }
      }
    } else {
      console.log('DevSync is not running.');
    }
  });

// ── dashboard ───────────────────────────────────────────────────────────────
program
  .command('dashboard')
  .description('Open the interactive terminal dashboard')
  .action(async () => {
    const { startDashboard } = await import('../dashboard/index.js');
    startDashboard();
  });

// Default: open dashboard (or help if not initialized)
program.action(async () => {
  const configPath = join(process.cwd(), '.devsync', 'config.json');
  if (!existsSync(configPath)) {
    program.help();
    return;
  }
  const { startDashboard } = await import('../dashboard/index.js');
  startDashboard();
});

program.parseAsync(process.argv).catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
