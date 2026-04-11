import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import type { DevSyncConfig } from '../types.js';

export function getDevSyncDir(root = process.cwd()): string {
  return join(root, '.devsync');
}

export function getConfigPath(root = process.cwd()): string {
  return join(getDevSyncDir(root), 'config.json');
}

export function readConfig(root = process.cwd()): DevSyncConfig {
  const configPath = getConfigPath(root);
  if (!existsSync(configPath)) {
    throw new Error(
      `DevSync not initialized in this directory.\nRun 'devsync init' to get started.`,
    );
  }
  return JSON.parse(readFileSync(configPath, 'utf-8')) as DevSyncConfig;
}

export function writeConfig(config: DevSyncConfig, root = process.cwd()): void {
  const dir = getDevSyncDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(getConfigPath(root), JSON.stringify(config, null, 2) + '\n', 'utf-8');
}

export function detectGitRepo(): { owner: string; name: string; repo: string } | null {
  try {
    const remoteUrl = execSync('git remote get-url origin', {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();

    // HTTPS: https://github.com/owner/repo.git
    const httpsMatch = remoteUrl.match(/https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (httpsMatch) {
      const owner = httpsMatch[1];
      const name = httpsMatch[2];
      return { owner, name, repo: `${owner}/${name}` };
    }

    // SSH: git@github.com:owner/repo.git
    const sshMatch = remoteUrl.match(/git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (sshMatch) {
      const owner = sshMatch[1];
      const name = sshMatch[2];
      return { owner, name, repo: `${owner}/${name}` };
    }

    return null;
  } catch {
    return null;
  }
}
