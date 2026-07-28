#!/usr/bin/env node

// Suppress React dev warnings before anything loads
const _origWarn = console.warn;
const _origErr = console.error;
console.warn = (...args: unknown[]) => { if (!String(args[0] ?? '').includes('Warning:')) _origWarn.apply(console, args); };
console.error = (...args: unknown[]) => { if (!String(args[0] ?? '').includes('Warning:')) _origErr.apply(console, args); };

import { Command } from 'commander';
import { execSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const program = new Command();
program
  .name('devsync')
  .description('Team awareness for AI-powered dev teams')
  .version('0.1.0');

const DEVSYNC_DIR = join(homedir(), '.devsync');
const LOCK_FILE = join(DEVSYNC_DIR, 'server.lock');
const SOCKET_PATH = join(DEVSYNC_DIR, 'server.sock');

// ── Helpers ──────────────────────────────────────────────────────────────────

function getRepo(): string {
  try {
    const configPath = join(process.cwd(), '.devsync', 'config.json');
    if (existsSync(configPath)) {
      return (JSON.parse(readFileSync(configPath, 'utf-8')) as { repo: string }).repo;
    }
  } catch { /* fall through */ }
  try {
    const remote = execSync('git remote get-url origin', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    const match = remote.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
    if (match) return `${match[1]}/${match[2]}`;
  } catch { /* fall through */ }
  console.error('Not in a git repo with a GitHub remote.');
  process.exit(1);
}

function getCurrentBranch(): string | null {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch { return null; }
}

function isGitRepo(): boolean {
  try {
    execSync('git rev-parse --is-inside-work-tree', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    return true;
  } catch { return false; }
}

function hasConfig(): boolean {
  return existsSync(join(process.cwd(), '.devsync', 'config.json'));
}

function isDaemonRunning(): boolean {
  if (!existsSync(LOCK_FILE)) return false;
  try {
    const pid = parseInt(readFileSync(LOCK_FILE, 'utf-8').trim());
    process.kill(pid, 0); // signal 0 = check if process exists
    return true;
  } catch { return false; }
}

async function ensureDaemon(): Promise<void> {
  if (isDaemonRunning()) return;

  // Spawn daemon as detached background process
  const daemonScript = join(__dirname, '..', 'daemon', 'index.js');
  const child = spawn('node', [daemonScript], {
    detached: true,
    stdio: 'ignore',
    cwd: process.cwd(),
    env: { ...process.env },
  });
  child.unref();

  // Wait for socket to appear (max 5s)
  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 100));
    if (existsSync(SOCKET_PATH) && isDaemonRunning()) return;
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

function severityColor(s: string): string {
  if (s === 'critical') return `\x1b[31m${s.toUpperCase()}\x1b[0m`;
  if (s === 'high') return `\x1b[33m${s.toUpperCase()}\x1b[0m`;
  if (s === 'medium') return `\x1b[33m${s}\x1b[0m`;
  return `\x1b[90m${s}\x1b[0m`;
}

// ── DEFAULT: Smart single command ───────────────────────────────────────────

program.action(async () => {
  const ora = (await import('ora')).default;
  const chalk = (await import('chalk')).default;

  // 1. Check git repo
  if (!isGitRepo()) {
    console.log(chalk.red('\n  Not a git repository.'));
    console.log(chalk.dim('  cd into a project with a GitHub remote and try again.\n'));
    process.exit(1);
  }

  // 2. First run — no config? Run init wizard inline
  if (!hasConfig()) {
    console.log(`\n  ${chalk.cyan('⚡')} ${chalk.bold('DevSync')} — First time setup\n`);

    const { runInitWizard } = await import('../init/wizard.js');
    await runInitWizard();

    // After init, if still no config, user cancelled
    if (!hasConfig()) {
      console.log(chalk.dim('\n  Setup cancelled.\n'));
      process.exit(0);
    }
  }

  // 3. Ensure daemon is running
  if (!isDaemonRunning()) {
    const daemonSpinner = ora('Starting daemon...').start();
    await ensureDaemon();
    daemonSpinner.succeed('Daemon running');
  }

  // 4. Launch TUI
  const { startDashboard } = await import('../dashboard/index.js');
  startDashboard();
});

// ── Subcommands (power user) ────────────────────────────────────────────────

// analyze
program
  .command('analyze [path]')
  .description('Build or refresh the persisted code intelligence index')
  .option('--force', 'Rebuild the complete index instead of updating changed files')
  .action(async (path: string | undefined, opts: { force?: boolean }) => {
    const ora = (await import('ora')).default;
    const repoPath = path ?? process.cwd();
    const repo = getRepo();
    const { getDb } = await import('../db/index.js');
    const { fullIndex, incrementalIndex } = await import('../code-intel/index.js');
    const db = getDb();
    const indexedFiles = (
      db.prepare('SELECT COUNT(*) AS count FROM file_index WHERE repo = ?').get(repo) as {
        count: number;
      }
    ).count;
    const full = Boolean(opts.force) || indexedFiles === 0;
    const spinner = ora(full ? 'Building code index...' : 'Refreshing code index...').start();

    try {
      const result = full
        ? await fullIndex(db, repo, repoPath)
        : await incrementalIndex(db, repo, repoPath);
      spinner.succeed(
        `${full ? 'Indexed' : 'Refreshed'} ${result.filesIndexed} files, `
        + `${result.symbolCount} symbols, ${result.refCount} relationships `
        + `(${(result.durationMs / 1000).toFixed(1)}s)`,
      );
    } catch (error) {
      spinner.fail('Code analysis failed');
      throw error;
    }
  });

// status
program
  .command('status')
  .description('Daemon health check')
  .action(async () => {
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('get_status', {}) as any;
      console.log(`DevSync v${result.version}`);
      console.log(`Daemon:    running (up ${Math.floor(result.uptime_seconds / 60)}m)`);
      console.log(`Sync:      ${result.sync_complete ? '✓ complete' : '⟳ in progress'}`);
      console.log(`Last sync: ${result.data_age_seconds !== null ? fmtAge(result.data_age_seconds) : 'never'}`);
      console.log(`Polling:   every ${result.poll_interval_seconds}s`);
      if (result.consecutive_failures > 0) console.log(`Failures:  \x1b[33m${result.consecutive_failures}x\x1b[0m`);
      if (result.rate_limit) console.log(`GH API:    ${result.rate_limit.remaining} req left`);
    } catch {
      console.log('Daemon is not running. Run: devsync');
    }
  });

// who
program
  .command('who <file>')
  .description('Who is working on this file?')
  .option('--json', 'Output raw JSON')
  .action(async (file: string, opts: { json?: boolean }) => {
    const repo = getRepo();
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('who_is_on', { repo, file }) as any;
      if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }
      if (result.entries.length === 0) {
        console.log(`\x1b[90m${file}\x1b[0m — no open PRs touching this file.`);
        return;
      }
      console.log(`\x1b[1m${file}\x1b[0m\n`);
      for (const e of result.entries) {
        const age = fmtAge(Math.floor(Date.now() / 1000) - e.updated_at);
        console.log(`  PR #${e.pr_number.toString().padEnd(5)} @${e.author_login.padEnd(16)} ${e.branch.padEnd(35)} +${e.additions}/-${e.deletions}  ${age}`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// conflicts
program
  .command('conflicts')
  .description('Show detected conflicts')
  .option('--mine', 'Only your conflicts')
  .option('--json', 'Output raw JSON')
  .action(async (opts: { mine?: boolean; json?: boolean }) => {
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
        console.log('\x1b[32m✓\x1b[0m No conflicts detected');
        return;
      }
      console.log(`\x1b[1m${conflicts.length} conflict${conflicts.length !== 1 ? 's' : ''}\x1b[0m\n`);
      for (const c of conflicts) {
        console.log(`  ${severityColor(c.severity).padEnd(20)}  @${c.author_a.padEnd(14)} ↔ @${c.author_b.padEnd(14)}`);
        console.log(`  \x1b[90m${c.branch_a} vs ${c.branch_b}\x1b[0m\n`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// prs
program
  .command('prs')
  .description('List open PRs')
  .option('--json', 'Output raw JSON')
  .action(async (opts: { json?: boolean }) => {
    const repo = getRepo();
    try {
      const { sendToDaemon } = await import('../mcp/daemon-client.js');
      const result = await sendToDaemon('get_prs', { repo }) as any;
      if (opts.json) { console.log(JSON.stringify(result.prs, null, 2)); return; }
      if (result.prs.length === 0) { console.log('No open PRs.'); return; }
      const active = result.prs.filter((p: any) => !p.is_stale);
      const stale = result.prs.filter((p: any) => p.is_stale);
      if (active.length > 0) {
        console.log(`\x1b[1mActive (${active.length})\x1b[0m\n`);
        for (const p of active) {
          const age = p.last_commit_at ? fmtAge(Math.floor(Date.now() / 1000) - p.last_commit_at) : '?';
          console.log(`  #${p.pr_number.toString().padEnd(5)} @${p.author_login.padEnd(14)} ${fmtScore(p.activity_score).padEnd(8)} ${p.head_branch.padEnd(36)} ${age}`);
        }
      }
      if (stale.length > 0) {
        console.log(`\n\x1b[90mStale (${stale.length})\x1b[0m`);
        for (const p of stale) {
          const age = p.last_commit_at ? fmtAge(Math.floor(Date.now() / 1000) - p.last_commit_at) : '?';
          console.log(`  \x1b[90m#${p.pr_number.toString().padEnd(5)} @${p.author_login.padEnd(14)} ${p.head_branch.padEnd(36)} ${age}\x1b[0m`);
        }
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// log
program
  .command('log <title>')
  .description('Log a team decision')
  .option('-t, --type <type>', 'Decision type', 'architecture')
  .option('-b, --body <body>', 'Decision body')
  .option('-f, --files <files>', 'Comma-separated files')
  .action(async (title: string, opts: { type: string; body?: string; files?: string }) => {
    const { writeDecision } = await import('../decisions/writer.js');
    try {
      let author = 'unknown';
      try { author = execSync('git config user.name', { encoding: 'utf-8' }).trim(); } catch {}
      const body = opts.body ?? title;
      const files = opts.files ? opts.files.split(',').map(f => f.trim()) : undefined;
      const filePath = writeDecision({ type: opts.type as any, title, body, author, context: files ? { files } : undefined });
      console.log(`\x1b[32m✓\x1b[0m Decision logged: ${filePath}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  });

// stop
program
  .command('stop')
  .description('Stop the daemon and persistent MCP service')
  .action(async () => {
    if (platform() === 'linux') {
      try {
        execSync('systemctl --user stop devsync-mcp', { stdio: 'ignore' });
      } catch { /* service may not be installed */ }
    } else if (platform() === 'darwin') {
      const mcpPlist = join(
        homedir(),
        'Library',
        'LaunchAgents',
        'com.devsync.mcp.plist',
      );
      if (existsSync(mcpPlist)) {
        try {
          execSync(`launchctl unload ${JSON.stringify(mcpPlist)}`, {
            stdio: 'ignore',
          });
        } catch { /* service may already be stopped */ }
      }
    }

    if (existsSync(LOCK_FILE)) {
      const pid = parseInt(readFileSync(LOCK_FILE, 'utf-8').trim());
      if (!isNaN(pid)) {
        try {
          process.kill(pid, 'SIGTERM');
          console.log(`DevSync stopped (PID ${pid})`);
        } catch {
          console.log('Process not found — cleaning up.');
        }
      }
    } else {
      console.log('DevSync is not running.');
    }
  });

// web
program
  .command('web')
  .description('Open web dashboard')
  .option('-p, --port <port>', 'Port', '7391')
  .action(async (opts: { port: string }) => {
    const { startWebServer } = await import('../web/server/index.js');
    const service = await startWebServer({
      port: Number.parseInt(opts.port),
      openBrowser: true,
    });

    const shutdown = async () => {
      await service.close();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    await new Promise(() => {});
  });

// mcp
program
  .command('mcp')
  .description('Start the authenticated Streamable HTTP MCP service')
  .option('--host <host>', 'Bind host', process.env.DEVSYNC_MCP_HOST ?? '127.0.0.1')
  .option('-p, --port <port>', 'Bind port', process.env.DEVSYNC_MCP_PORT ?? '7392')
  .option(
    '--allowed-hosts <hosts>',
    'Comma-separated Host header allowlist',
    process.env.DEVSYNC_MCP_ALLOWED_HOSTS,
  )
  .option(
    '--allowed-origins <origins>',
    'Comma-separated browser Origin allowlist',
    process.env.DEVSYNC_MCP_ALLOWED_ORIGINS,
  )
  .action(async (opts: {
    host: string;
    port: string;
    allowedHosts?: string;
    allowedOrigins?: string;
  }) => {
    const { getOrCreateMcpToken, MCP_TOKEN_PATH } = await import(
      '../mcp/auth-token.js'
    );
    const { startMcpHttpServer } = await import('../mcp/http-server.js');
    const service = await startMcpHttpServer({
      host: opts.host,
      port: Number.parseInt(opts.port, 10),
      token: getOrCreateMcpToken(),
      allowedHosts: opts.allowedHosts
        ?.split(',')
        .map((value) => value.trim())
        .filter(Boolean),
      allowedOrigins: opts.allowedOrigins
        ?.split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    });
    console.log(`DevSync MCP bearer token: ${MCP_TOKEN_PATH}`);

    const shutdown = async () => {
      await service.close();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    await new Promise(() => {});
  });

// uninstall
program
  .command('uninstall')
  .description('Remove DevSync completely')
  .action(async () => {
    const chalk = (await import('chalk')).default;
    console.log(`\n  ${chalk.red('Removing DevSync...')}\n`);

    // 1. Kill daemon
    if (existsSync(LOCK_FILE)) {
      try {
        const pid = parseInt(readFileSync(LOCK_FILE, 'utf-8').trim());
        process.kill(pid, 'SIGTERM');
        console.log(`  ${chalk.green('✓')} Daemon stopped (PID ${pid})`);
      } catch { /* already dead */ }
    }

    const { rmSync } = await import('node:fs');
    // 2. Remove ~/.devsync (database, socket, lock, token)
    if (existsSync(DEVSYNC_DIR)) {
      rmSync(DEVSYNC_DIR, { recursive: true, force: true });
      console.log(`  ${chalk.green('✓')} Removed ~/.devsync`);
    }

    // 3. Remove project .devsync config
    const projectDir = join(process.cwd(), '.devsync');
    if (existsSync(projectDir)) {
      rmSync(projectDir, { recursive: true, force: true });
      console.log(`  ${chalk.green('✓')} Removed .devsync/ from project`);
    }

    // 4. Remove systemd/launchd service
    const os = platform();
    if (os === 'linux') {
      const servicePaths = [
        join(homedir(), '.config', 'systemd', 'user', 'devsync.service'),
        join(homedir(), '.config', 'systemd', 'user', 'devsync-mcp.service'),
      ];
      try { execSync('systemctl --user disable --now devsync 2>/dev/null', { encoding: 'utf-8' }); } catch {}
      try { execSync('systemctl --user disable --now devsync-mcp 2>/dev/null', { encoding: 'utf-8' }); } catch {}
      for (const servicePath of servicePaths) {
        if (!existsSync(servicePath)) continue;
        rmSync(servicePath, { force: true });
      }
      try { execSync('systemctl --user daemon-reload 2>/dev/null', { encoding: 'utf-8' }); } catch {}
      console.log(`  ${chalk.green('✓')} Removed systemd services`);
    } else if (os === 'darwin') {
      const plistPaths = [
        join(homedir(), 'Library', 'LaunchAgents', 'com.devsync.daemon.plist'),
        join(homedir(), 'Library', 'LaunchAgents', 'com.devsync.mcp.plist'),
      ];
      for (const plistPath of plistPaths) {
        if (!existsSync(plistPath)) continue;
        try { execSync(`launchctl unload ${plistPath} 2>/dev/null`, { encoding: 'utf-8' }); } catch {}
        rmSync(plistPath, { force: true });
      }
      console.log(`  ${chalk.green('✓')} Removed LaunchAgents`);
    }

    // 5. Unlink global binary
    try {
      execSync('npm unlink -g devsync 2>/dev/null', { encoding: 'utf-8' });
      console.log(`  ${chalk.green('✓')} Unlinked global binary`);
    } catch { /* might not be linked */ }

    console.log(`\n  ${chalk.green('Done.')} DevSync completely removed.\n`);
  });

// Hidden: init (for re-running setup)
program
  .command('init', { hidden: true })
  .action(async () => {
    const { runInitWizard } = await import('../init/wizard.js');
    await runInitWizard();
  });

// Hidden: daemon start (for systemd/launchd)
program
  .command('daemon', { hidden: true })
  .command('start')
  .action(async () => {
    const { startDaemon } = await import('../daemon/index.js');
    await startDaemon();
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
