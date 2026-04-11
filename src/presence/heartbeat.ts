import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ── Types ────────────────────────────────────────────────────────────────────

export interface UserPresence {
  user: string;
  branch: string;
  last_commit: {
    sha: string;
    short_sha: string;
    message: string;
    at: number;
    pushed: boolean;
  } | null;
  modified_files: string[];
  online: boolean;
  last_heartbeat: number;
}

export interface TeamPresence {
  members: UserPresence[];
  gist_id: string;
}

// ── Local State ──────────────────────────────────────────────────────────────

function git(cmd: string): string {
  try {
    return execSync(`git ${cmd}`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
  } catch {
    return '';
  }
}

function getLocalState(username: string): UserPresence {
  const branch = git('rev-parse --abbrev-ref HEAD') || 'main';
  const sha = git('log -1 --format=%H') || '';
  const shortSha = git('log -1 --format=%h') || '';
  const message = git('log -1 --format=%s') || '';
  const commitTime = git('log -1 --format=%at') || '0';

  // Check if HEAD is pushed to origin
  let pushed = false;
  if (sha) {
    const remoteSha = git(`rev-parse origin/${branch} 2>/dev/null`);
    // If local HEAD exists on the remote branch, it's pushed
    if (remoteSha) {
      const mergeBase = git(`merge-base ${sha} origin/${branch}`);
      pushed = mergeBase === sha || remoteSha === sha;
    }
    // Also check: if our commit is an ancestor of origin/branch
    if (!pushed && sha) {
      const isAncestor = git(`merge-base --is-ancestor ${sha} origin/${branch} && echo yes`);
      pushed = isAncestor === 'yes';
    }
  }

  // Get modified/untracked files (uncommitted changes)
  const statusRaw = git('status --porcelain -uno');
  const modifiedFiles = statusRaw
    ? statusRaw.split('\n').map(l => l.slice(3).trim()).filter(Boolean)
    : [];

  return {
    user: username,
    branch,
    last_commit: sha ? {
      sha,
      short_sha: shortSha,
      message: message.slice(0, 100),
      at: parseInt(commitTime, 10),
      pushed,
    } : null,
    modified_files: modifiedFiles.slice(0, 20),
    online: true,
    last_heartbeat: Math.floor(Date.now() / 1000),
  };
}

// ── GitHub Gist Operations ───────────────────────────────────────────────────

function loadToken(): string | null {
  const tokenFile = join(homedir(), '.devsync', '.env');
  if (!existsSync(tokenFile)) return null;
  const content = readFileSync(tokenFile, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const eqIdx = trimmed.indexOf('=');
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key === 'GITHUB_TOKEN' && value.length > 0) return value;
  }
  return null;
}

function getUsername(): string {
  try {
    return execSync('git config user.name', { encoding: 'utf-8', timeout: 3000 }).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Create a new secret gist for team presence.
 * Returns the gist ID.
 */
export async function createPresenceGist(token: string): Promise<string> {
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'devsync/0.1.0',
    },
    body: JSON.stringify({
      description: 'DevSync Team Presence (auto-managed)',
      public: false,
      files: {
        '_devsync_presence.json': {
          content: JSON.stringify({ created_at: new Date().toISOString(), version: 1 }),
        },
      },
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to create presence gist: ${res.status} ${text}`);
  }

  const data = (await res.json()) as { id: string };
  return data.id;
}

/**
 * Publish local state to the shared gist.
 */
export async function publishPresence(gistId: string): Promise<void> {
  const token = loadToken();
  if (!token || !gistId) return;

  const username = getUsername();
  const state = getLocalState(username);
  const fileName = `${username.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;

  const res = await fetch(`https://api.github.com/gists/${gistId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'devsync/0.1.0',
    },
    body: JSON.stringify({
      files: {
        [fileName]: { content: JSON.stringify(state, null, 2) },
      },
    }),
  });

  if (!res.ok && res.status !== 404) {
    // Silently fail — presence is non-critical
  }
}

/**
 * Read all team members' presence from the gist.
 */
export async function readTeamPresence(gistId: string): Promise<UserPresence[]> {
  const token = loadToken();
  if (!token || !gistId) return [];

  const res = await fetch(`https://api.github.com/gists/${gistId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'devsync/0.1.0',
    },
  });

  if (!res.ok) return [];

  const data = (await res.json()) as { files: Record<string, { content: string }> };
  const members: UserPresence[] = [];

  for (const [filename, file] of Object.entries(data.files)) {
    if (filename === '_devsync_presence.json') continue;
    try {
      const presence = JSON.parse(file.content) as UserPresence;
      // Mark offline if no heartbeat in 5 minutes
      const age = Math.floor(Date.now() / 1000) - presence.last_heartbeat;
      presence.online = age < 300;
      members.push(presence);
    } catch { /* skip malformed */ }
  }

  // Sort: online first, then by last heartbeat
  members.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return b.last_heartbeat - a.last_heartbeat;
  });

  return members;
}
