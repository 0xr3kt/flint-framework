import { input, confirm } from '@inquirer/prompts';
import ora from 'ora';
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  appendFileSync,
  chmodSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectGitRepo, writeConfig, getDevSyncDir } from './config.js';
import { saveGitHubToken } from '../auth/token.js';
import { deviceFlowAuth, openBrowser } from '../auth/device-flow.js';
import { getOrCreateMcpToken } from '../mcp/auth-token.js';
import { ensureBundledFlint } from '../flint/runtime.js';
import type { DevSyncConfig } from '../types.js';

const HOME = homedir();

// ── Step 1: Token acquisition ─────────────────────────────────────────────────

/**
 * Try to grab the token from the `gh` CLI silently.
 * Returns null if gh isn't installed or not authenticated.
 */
function tryGhCliToken(): string | null {
  try {
    const result = spawnSync('gh', ['auth', 'token'], {
      encoding: 'utf-8',
      timeout: 3000,
    });
    const token = result.stdout?.trim();
    if (token && token.length > 10 && !token.includes(' ')) return token;
    return null;
  } catch {
    return null;
  }
}

async function acquireToken(): Promise<{ token: string; login: string }> {
  // Strategy 1: Try gh CLI first — zero friction if they're already logged in
  const spinner = ora('Looking for existing GitHub auth...').start();
  const ghToken = tryGhCliToken();

  if (ghToken) {
    try {
      const user = await validateToken(ghToken);
      spinner.succeed(`Found gh CLI auth — authenticated as @${user}`);
      return { token: ghToken, login: user };
    } catch {
      spinner.info('gh CLI token found but invalid, trying other methods...');
    }
  } else {
    spinner.info('No gh CLI found, trying Device Flow...');
  }

  // Strategy 2: GitHub Device Flow (browser opens → user clicks authorize → done)
  try {
    const deviceSpinner = ora('Starting GitHub Device Flow...').start();
    const result = await deviceFlowAuth();
    if (result) {
      deviceSpinner.succeed(`Authenticated as @${result.login}`);
      return result;
    }
    deviceSpinner.info('No OAuth client_id configured, falling back to manual token.');
  } catch (err) {
    console.log(`  \x1b[33m⚠\x1b[0m Device Flow failed: ${err instanceof Error ? err.message : err}`);
    console.log('  Falling back to manual token...\n');
  }

  // Strategy 3: Manual PAT — open the token page with scopes pre-filled
  const tokenUrl =
    'https://github.com/settings/tokens/new?scopes=repo,read:org,read:user&description=DevSync';

  console.log('\n  Opening GitHub token page in your browser...');
  openBrowser(tokenUrl);
  console.log(`  If it didn't open: ${tokenUrl}`);
  console.log('  Select scopes: repo · read:org · read:user\n');

  const token = await input({
    message: 'Paste your token here:',
    validate: (v) => v.trim().length > 10 || 'Too short — paste the full token',
  });

  const validateSpinner = ora('Validating...').start();
  try {
    const login = await validateToken(token.trim());
    validateSpinner.succeed(`Authenticated as @${login}`);
    return { token: token.trim(), login };
  } catch (err) {
    validateSpinner.fail(`Invalid token: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

async function validateToken(token: string): Promise<string> {
  const res = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'devsync/0.1.0' },
  });
  if (res.status === 401) throw new Error('Unauthorized');
  const data = (await res.json()) as { login: string };
  return data.login;
}

// ── Step 2: IDE config patching ───────────────────────────────────────────────

interface IdeConfig {
  name: string;
  configPath: string;
  detected: boolean;
}

function devsyncBinPath(): string {
  // Find the devsync binary — works both via npx and npm link
  try {
    return execSync('which devsync', { encoding: 'utf-8' }).trim();
  } catch {
    // Fallback: use node + the dist entry
    const selfDir = dirname(fileURLToPath(import.meta.url));
    return `node ${join(selfDir, '..', '..', 'bin', 'devsync.js')}`;
  }
}

function buildMcpEntry(token: string): object {
  return {
    type: 'http',
    url: 'http://127.0.0.1:7392/mcp',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  };
}

function detectIdes(): IdeConfig[] {
  const configs: IdeConfig[] = [
    {
      name: 'Claude Code',
      configPath: join(HOME, '.claude', 'settings.json'),
      detected: existsSync(join(HOME, '.claude')),
    },
    {
      name: 'Cursor',
      configPath: join(HOME, '.cursor', 'mcp.json'),
      detected: existsSync(join(HOME, '.cursor')),
    },
    {
      name: 'VS Code (Copilot)',
      configPath: join(HOME, '.vscode', 'mcp.json'),
      detected: existsSync(join(HOME, '.vscode')),
    },
  ];
  return configs.filter((c) => c.detected);
}

function patchIdeConfig(ide: IdeConfig, token: string): void {
  const mcpEntry = buildMcpEntry(token);
  const configDir = dirname(ide.configPath);
  mkdirSync(configDir, { recursive: true });

  let config: Record<string, unknown> = {};
  if (existsSync(ide.configPath)) {
    try {
      config = JSON.parse(readFileSync(ide.configPath, 'utf-8')) as Record<string, unknown>;
    } catch { /* start fresh */ }
  }

  // Both Claude Code and Cursor use the same mcpServers structure
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
  servers['devsync'] = mcpEntry;
  config.mcpServers = servers;

  writeFileSync(ide.configPath, JSON.stringify(config, null, 2) + '\n');
  chmodSync(ide.configPath, 0o600);
}

// ── Step 3: Background service install ────────────────────────────────────────

function installLaunchAgent(binPath: string): void {
  const plistDir = join(HOME, 'Library', 'LaunchAgents');
  mkdirSync(plistDir, { recursive: true });

  const plistPath = join(plistDir, 'com.devsync.daemon.plist');
  const logPath = join(HOME, '.devsync', 'daemon.log');

  // Build the program arguments
  const isNodeFallback = binPath.startsWith('node ');
  const programArgs = isNodeFallback
    ? `<string>node</string>\n\t\t${binPath.split(' ').slice(1).map(p => `<string>${p}</string>`).join('\n\t\t')}\n\t\t<string>daemon</string>\n\t\t<string>start</string>`
    : `<string>${binPath}</string>\n\t\t<string>daemon</string>\n\t\t<string>start</string>`;

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>com.devsync.daemon</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t${programArgs}
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>StandardOutPath</key>
\t<string>${logPath}</string>
\t<key>StandardErrorPath</key>
\t<string>${logPath}</string>
\t<key>WorkingDirectory</key>
\t<string>${process.cwd()}</string>
</dict>
</plist>
`;

  writeFileSync(plistPath, plist);

  const mcpPlistPath = join(plistDir, 'com.devsync.mcp.plist');
  const mcpLogPath = join(HOME, '.devsync', 'mcp.log');
  const mcpProgramArgs = isNodeFallback
    ? `<string>node</string>\n\t\t${binPath.split(' ').slice(1).map(p => `<string>${p}</string>`).join('\n\t\t')}\n\t\t<string>mcp</string>`
    : `<string>${binPath}</string>\n\t\t<string>mcp</string>`;
  const mcpPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>com.devsync.mcp</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t${mcpProgramArgs}
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>StandardOutPath</key>
\t<string>${mcpLogPath}</string>
\t<key>StandardErrorPath</key>
\t<string>${mcpLogPath}</string>
\t<key>WorkingDirectory</key>
\t<string>${process.cwd()}</string>
</dict>
</plist>
`;
  writeFileSync(mcpPlistPath, mcpPlist);

  // Load it immediately
  try {
    spawnSync('launchctl', ['unload', plistPath], { encoding: 'utf-8' });
    spawnSync('launchctl', ['load', plistPath], { encoding: 'utf-8' });
    spawnSync('launchctl', ['unload', mcpPlistPath], { encoding: 'utf-8' });
    spawnSync('launchctl', ['load', mcpPlistPath], { encoding: 'utf-8' });
  } catch { /* ignore — will start on next login */ }
}

function installSystemdService(binPath: string): void {
  const serviceDir = join(HOME, '.config', 'systemd', 'user');
  mkdirSync(serviceDir, { recursive: true });

  const servicePath = join(serviceDir, 'devsync.service');
  const mcpServicePath = join(serviceDir, 'devsync-mcp.service');
  const logPath = join(HOME, '.devsync', 'daemon.log');
  const mcpLogPath = join(HOME, '.devsync', 'mcp.log');

  const execStart = binPath.startsWith('node ')
    ? `/usr/bin/env ${binPath} daemon start`
    : `${binPath} daemon start`;

  const service = `[Unit]
Description=DevSync daemon
After=network.target

[Service]
Type=simple
ExecStart=${execStart}
WorkingDirectory=${process.cwd()}
Restart=on-failure
RestartSec=10
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;

  writeFileSync(servicePath, service);

  const mcpExecStart = binPath.startsWith('node ')
    ? `/usr/bin/env ${binPath} mcp`
    : `${binPath} mcp`;
  const mcpService = `[Unit]
Description=DevSync Streamable HTTP MCP service
After=network.target devsync.service

[Service]
Type=simple
ExecStart=${mcpExecStart}
WorkingDirectory=${process.cwd()}
Restart=on-failure
RestartSec=5
StandardOutput=append:${mcpLogPath}
StandardError=append:${mcpLogPath}

[Install]
WantedBy=default.target
`;
  writeFileSync(mcpServicePath, mcpService);

  try {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf-8' });
    spawnSync('systemctl', ['--user', 'enable', '--now', 'devsync'], { encoding: 'utf-8' });
    spawnSync('systemctl', ['--user', 'enable', '--now', 'devsync-mcp'], {
      encoding: 'utf-8',
    });
  } catch { /* ignore */ }
}

function installBackgroundService(binPath: string): boolean {
  try {
    if (platform() === 'darwin') {
      installLaunchAgent(binPath);
      return true;
    } else if (platform() === 'linux') {
      installSystemdService(binPath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// openBrowser is imported from ../auth/device-flow.js

async function installFlintRuntime(): Promise<void> {
  const spinner = ora('Installing Flint agent runtime...').start();
  try {
    await ensureBundledFlint();
    spinner.succeed('Flint installed for detected AI agents');
  } catch (error) {
    spinner.fail('Flint agent setup failed; existing agent configuration was preserved');
    throw error;
  }
}

// ── Main wizard ───────────────────────────────────────────────────────────────

export async function runInitWizard(): Promise<void> {
  console.log('\n  ⚡ DevSync — Team awareness for AI-powered dev teams\n');
  console.log('─'.repeat(50));

  // 1. Detect repo
  const repoSpinner = ora('Detecting repository...').start();
  const detected = detectGitRepo();
  if (!detected) {
    repoSpinner.fail("No GitHub remote found. Run this inside a git repo.");
    process.exit(1);
  }

  // Check if already initialized
  if (existsSync(join(getDevSyncDir(), 'config.json'))) {
    repoSpinner.succeed(`Repo: ${detected.repo} (already initialized)`);
    await installFlintRuntime();
    console.log('\n  ✓ DevSync is already set up in this repo.');
    console.log('  Run `devsync start` to launch the dashboard.\n');
    return;
  }
  repoSpinner.succeed(`Repo: ${detected.repo}`);

  // 2. GitHub auth (optional — code intelligence works without it)
  const wantToken = await confirm({
    message: 'Add a GitHub token? (enables team PR sync — you can add this later)',
    default: false,
  });

  let login = 'developer';
  let token: string | null = null;

  if (wantToken) {
    const result = await acquireToken();
    token = result.token;
    login = result.login;
    saveGitHubToken(token);
  } else {
    console.log('  Skipping GitHub auth — code intelligence will still work.');
    console.log('  Run `devsync init` again later to add a token for team features.\n');
  }

  // 3. Detect base branch
  const branchSpinner = ora('Reading repo info...').start();
  let baseBranch = 'main';
  if (token) {
    try {
      const res = await fetch(`https://api.github.com/repos/${detected.repo}`, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'devsync/0.1.0' },
      });
      const data = (await res.json()) as { default_branch?: string };
      baseBranch = data.default_branch ?? 'main';
      branchSpinner.succeed(`Default branch: ${baseBranch}`);
    } catch {
      branchSpinner.warn('Could not detect branch, defaulting to main');
    }
  } else {
    // Try to detect from local git
    try {
      const { execSync } = await import('node:child_process');
      const branch = execSync('git symbolic-ref refs/remotes/origin/HEAD', { encoding: 'utf-8' }).trim().replace('refs/remotes/origin/', '');
      baseBranch = branch;
      branchSpinner.succeed(`Default branch: ${baseBranch} (from git)`);
    } catch {
      branchSpinner.info('Using default branch: main');
    }
  }

  // 4. Set up team presence (shared gist for live status)
  let presenceGistId: string | undefined;
  if (token) {
    // Check if config already has a gist ID (teammate already set it up)
    const existingConfigPath = join(getDevSyncDir(), 'config.json');
    if (existsSync(existingConfigPath)) {
      try {
        const existing = JSON.parse(readFileSync(existingConfigPath, 'utf-8')) as { presence_gist_id?: string };
        presenceGistId = existing.presence_gist_id;
      } catch { /* ignore */ }
    }

    if (!presenceGistId) {
      const presenceSpinner = ora('Setting up team presence...').start();
      try {
        const { createPresenceGist } = await import('../presence/heartbeat.js');
        presenceGistId = await createPresenceGist(token);
        presenceSpinner.succeed('Team presence board created');
      } catch {
        presenceSpinner.info('Team presence skipped (add gist scope to enable)');
      }
    }
  }

  // 5. Write config
  const config: DevSyncConfig & { presence_gist_id?: string } = {
    repo: detected.repo,
    owner: detected.owner,
    name: detected.name,
    base_branch: baseBranch,
    workflow: 'auto',
    stale_pr_days: 21,
    team_members: [],
    context_refresh_interval: 600,
    ...(presenceGistId ? { presence_gist_id: presenceGistId } : {}),
  };
  writeConfig(config as DevSyncConfig);

  // Create decisions directory + schema
  const decisionsDir = join(getDevSyncDir(), 'decisions');
  mkdirSync(decisionsDir, { recursive: true });
  writeFileSync(
    join(getDevSyncDir(), 'decisions-schema.json'),
    JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', title: 'DevSync Decision', type: 'object' }, null, 2) + '\n',
  );

  // Add .devsync/.env to .gitignore (token must never be committed)
  const gitignorePath = join(process.cwd(), '.gitignore');
  const gitignoreEntry = '\n# DevSync — token is local only\n.devsync/.env\n';
  if (!existsSync(gitignorePath) || !readFileSync(gitignorePath, 'utf-8').includes('.devsync/.env')) {
    appendFileSync(gitignorePath, gitignoreEntry);
  }

  console.log(`\n  ✓ Config written to .devsync/config.json`);

  // 5. Patch IDE configs
  const binPath = devsyncBinPath();
  const mcpToken = getOrCreateMcpToken();
  const ides = detectIdes();
  if (ides.length > 0) {
    console.log('\n  Detected AI IDEs:');
    for (const ide of ides) {
      try {
        patchIdeConfig(ide, mcpToken);
        console.log(`  ✓ ${ide.name} — MCP config updated`);
      } catch {
        console.log(`  ✗ ${ide.name} — could not patch (update manually)`);
      }
    }
  } else {
    console.log('\n  No AI IDEs detected — add devsync manually to your MCP config.');
  }

  // 6. Install background service
  console.log('');
  const serviceSpinner = ora('Installing background service...').start();
  const serviceInstalled = installBackgroundService(binPath);
  if (serviceInstalled) {
    serviceSpinner.succeed('Daemon installed — starts automatically on login');
  } else {
    serviceSpinner.warn('Could not install service (Windows not supported). Start manually: devsync daemon start');
  }

  // 7. Install Flint for every detected AI agent
  await installFlintRuntime();

  // 8. Done — print next steps
  console.log('\n' + '─'.repeat(50));
  console.log(`\n  ✓ DevSync is ready${token ? `, @${login}` : ''}!\n`);
  console.log('  Next:');
  console.log(`  1. Run: devsync start`);
  console.log(`  2. Share: git add .devsync/config.json && git commit -m "add devsync" && git push`);
  console.log(`  3. Teammates run: git pull && npx devsync init`);
  if (!token) {
    console.log(`\n  To enable team PR sync later: devsync init (and add a token)`);
  }
  console.log('');
}
