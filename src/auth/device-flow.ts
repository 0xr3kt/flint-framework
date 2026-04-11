import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// ── Types ────────────────────────────────────────────────────────────────────

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  scope: string;
}

interface DeviceFlowError {
  error: string;
  error_description?: string;
}

// ── Client ID Resolution ─────────────────────────────────────────────────────

export function resolveClientId(): string | null {
  // 1. Environment variable
  if (process.env.DEVSYNC_CLIENT_ID) return process.env.DEVSYNC_CLIENT_ID;

  // 2. Local config file
  const configPath = join(process.cwd(), '.devsync', 'config.json');
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { oauth_client_id?: string };
      if (config.oauth_client_id) return config.oauth_client_id;
    } catch { /* ignore */ }
  }

  // 3. Global client_id file
  const globalPath = join(homedir(), '.devsync', 'client_id');
  if (existsSync(globalPath)) {
    const id = readFileSync(globalPath, 'utf-8').trim();
    if (id.length > 5) return id;
  }

  return null;
}

// ── Browser ──────────────────────────────────────────────────────────────────

export function openBrowser(url: string): void {
  const cmd = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'start' : 'xdg-open';
  try {
    spawnSync(cmd, [url], { stdio: 'ignore' });
  } catch { /* ignore — user can open manually */ }
}

// ── Device Flow Steps ────────────────────────────────────────────────────────

/**
 * Step 1: Request device + user codes from GitHub
 */
export async function requestDeviceCode(
  clientId: string,
  scopes = 'repo read:org read:user',
): Promise<DeviceCodeResponse> {
  const res = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ client_id: clientId, scope: scopes }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub device code request failed (${res.status}): ${text}`);
  }

  return (await res.json()) as DeviceCodeResponse;
}

/**
 * Step 2: Poll for the access token until user authorizes (or timeout)
 */
export async function pollForToken(
  clientId: string,
  deviceCode: string,
  interval: number,
  expiresIn: number,
): Promise<string> {
  const deadline = Date.now() + expiresIn * 1000;
  let pollInterval = interval * 1000; // seconds → ms

  while (Date.now() < deadline) {
    await sleep(pollInterval);

    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    });

    const data = (await res.json()) as TokenResponse | DeviceFlowError;

    if ('access_token' in data && data.access_token) {
      return data.access_token;
    }

    const err = data as DeviceFlowError;

    if (err.error === 'authorization_pending') {
      continue; // user hasn't authorized yet — keep polling
    }

    if (err.error === 'slow_down') {
      pollInterval += 5000; // GitHub asks us to slow down
      continue;
    }

    if (err.error === 'expired_token') {
      throw new Error('Authorization timed out. Please try again.');
    }

    if (err.error === 'access_denied') {
      throw new Error('Authorization was denied by the user.');
    }

    throw new Error(`Unexpected response: ${err.error} — ${err.error_description ?? ''}`);
  }

  throw new Error('Authorization timed out. Please try again.');
}

/**
 * Validate a GitHub token and return the username
 */
export async function validateToken(token: string): Promise<string> {
  const res = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'devsync/0.1.0' },
  });
  if (!res.ok) throw new Error(`Token validation failed (${res.status})`);
  const data = (await res.json()) as { login: string };
  return data.login;
}

/**
 * Full Device Flow: request code → open browser → poll → validate → return token + login
 *
 * Returns null if no client_id is available (caller should fall back to other methods)
 */
export async function deviceFlowAuth(
  clientId?: string,
): Promise<{ token: string; login: string } | null> {
  const id = clientId ?? resolveClientId();
  if (!id) return null;

  // Step 1: Get device code
  const device = await requestDeviceCode(id);

  // Step 2: Open browser (use verification_uri_complete which auto-fills the code)
  console.log('');
  console.log('  ┌──────────────────────────────────────────────┐');
  console.log(`  │  Open: ${device.verification_uri.padEnd(37)}│`);
  console.log(`  │  Code: \x1b[1m\x1b[36m${device.user_code.padEnd(37)}\x1b[0m│`);
  console.log('  └──────────────────────────────────────────────┘');
  console.log('');

  openBrowser(device.verification_uri_complete || device.verification_uri);

  // Step 3: Poll for token
  const token = await pollForToken(id, device.device_code, device.interval, device.expires_in);

  // Step 4: Validate
  const login = await validateToken(token);

  return { token, login };
}

// ── Util ─────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
