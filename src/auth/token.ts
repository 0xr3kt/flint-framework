import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEVSYNC_DIR = join(homedir(), '.devsync');
const TOKEN_FILE = join(DEVSYNC_DIR, '.env');

export const TOKEN_FILE_PATH = TOKEN_FILE;

/**
 * Reads GITHUB_TOKEN from ~/.devsync/.env
 * File format: KEY=VALUE (one per line, # for comments, optional quotes)
 */
export function getGitHubToken(): string {
  if (!existsSync(TOKEN_FILE)) {
    throw new Error(
      `GitHub token not found. Run 'devsync init' to set up your token.\nExpected: ${TOKEN_FILE}`,
    );
  }

  const content = readFileSync(TOKEN_FILE, 'utf-8');

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || !trimmed.includes('=')) continue;

    const eqIdx = trimmed.indexOf('=');
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key === 'GITHUB_TOKEN' && value.length > 0) {
      return value;
    }
  }

  throw new Error(
    `GITHUB_TOKEN not found in ${TOKEN_FILE}.\nRun 'devsync init' to configure your token.`,
  );
}

/**
 * Writes the GitHub token to ~/.devsync/.env
 */
export function saveGitHubToken(token: string): void {
  mkdirSync(DEVSYNC_DIR, { recursive: true });
  writeFileSync(TOKEN_FILE, `GITHUB_TOKEN=${token}\n`, { encoding: 'utf-8', mode: 0o600 });
}
