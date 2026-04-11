#!/usr/bin/env node
/**
 * Runs automatically after `npm install`.
 * Silently sets up DevSync if a .devsync/config.json exists in the project.
 * If not, does nothing — only the repo owner runs `devsync init` first.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// The project root is where npm install was run (two levels up from node_modules/devsync/dist/src)
const projectRoot = process.env.INIT_CWD ?? process.cwd();
const configPath = join(projectRoot, '.devsync', 'config.json');
const tokenPath = join(process.env.HOME ?? '~', '.devsync', '.env');

// Nothing to do if the repo hasn't been initialized yet
if (!existsSync(configPath)) process.exit(0);

// Already set up on this machine — skip silently
if (existsSync(tokenPath)) process.exit(0);

// Config exists but this person hasn't authenticated yet — run init
console.log('\n⚡ DevSync detected — running setup (30 seconds)...\n');

const devsyncBin = join(projectRoot, 'node_modules', '.bin', 'devsync');

spawnSync(devsyncBin, ['init'], {
  stdio: 'inherit',
  cwd: projectRoot,
});
