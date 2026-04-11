import { connect, type Socket } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const DEVSYNC_DIR = join(homedir(), '.devsync');
const SOCKET_PATH = join(DEVSYNC_DIR, 'server.sock');
const LOCK_FILE = join(DEVSYNC_DIR, 'server.lock');

interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

interface RpcResponse {
  id: string;
  result?: unknown;
  error?: string;
}

let _requestCounter = 0;
function nextId(): string {
  return String(++_requestCounter);
}

/**
 * Checks if the daemon process is alive via the lock file.
 */
function isDaemonRunning(): boolean {
  if (!existsSync(LOCK_FILE)) return false;
  try {
    const pid = parseInt(readFileSync(LOCK_FILE, 'utf-8').trim());
    if (isNaN(pid)) return false;
    process.kill(pid, 0); // signal 0 = check existence only
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts the daemon as a detached background process.
 * Returns a promise that resolves when the socket is available (up to 8s).
 */
async function startDaemon(): Promise<void> {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const daemonEntry = join(__dirname, '..', 'daemon', 'index.js');

  const child = spawn(process.execPath, [daemonEntry], {
    detached: true,
    stdio: 'ignore',
    cwd: process.cwd(),
  });
  child.unref();

  // Wait for socket to appear (poll every 200ms, up to 8s)
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, 200));
    if (existsSync(SOCKET_PATH) && isDaemonRunning()) return;
  }
  throw new Error('DevSync daemon failed to start within 8 seconds.');
}

/**
 * Sends a single RPC request to the daemon socket.
 * Connects, sends, reads response, disconnects.
 * If daemon is not running, starts it first (with up to 8s wait).
 */
export async function sendToDaemon<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  // Ensure daemon is running
  if (!isDaemonRunning()) {
    await startDaemon();
  }

  return new Promise<T>((resolve, reject) => {
    const id = nextId();
    const request: RpcRequest = { id, method, params };

    let socket: Socket;
    try {
      socket = connect(SOCKET_PATH);
    } catch (err) {
      reject(new Error(`Cannot connect to DevSync daemon: ${err}`));
      return;
    }

    let buffer = '';
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Daemon request timed out (method: ${method})`));
    }, 10_000);

    socket.on('connect', () => {
      socket.write(JSON.stringify(request) + '\n');
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const resp = JSON.parse(trimmed) as RpcResponse;
          if (resp.id === id) {
            clearTimeout(timeout);
            socket.destroy();
            if (resp.error) {
              reject(new Error(`Daemon error: ${resp.error}`));
            } else {
              resolve(resp.result as T);
            }
          }
        } catch {
          // ignore malformed lines
        }
      }
    });

    socket.on('error', (err) => {
      clearTimeout(timeout);
      reject(new Error(`Daemon socket error: ${err.message}`));
    });
  });
}
