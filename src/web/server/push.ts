import type { WebSocketServer, WebSocket } from 'ws';
import { sendToDaemon } from '../../mcp/daemon-client.js';
import { getDb } from '../../db/index.js';
import { getPullRequests } from '../../db/queries/pull_requests.js';

let intervalHandle: ReturnType<typeof setInterval> | null = null;

function broadcast(wss: WebSocketServer, type: string, payload: unknown): void {
  const msg = JSON.stringify({ type, payload });
  wss.clients.forEach((client: WebSocket) => {
    if (client.readyState === 1 /* OPEN */) {
      client.send(msg);
    }
  });
}

async function pushUpdate(wss: WebSocketServer, repo: string): Promise<void> {
  if (wss.clients.size === 0) return; // no connected clients, skip

  const [statusResult, conflictsResult] = await Promise.allSettled([
    sendToDaemon('get_status', {}),
    sendToDaemon('get_conflicts', { repo }),
  ]);

  if (statusResult.status === 'fulfilled') {
    broadcast(wss, 'status', statusResult.value);
  }
  if (conflictsResult.status === 'fulfilled') {
    broadcast(wss, 'conflicts', conflictsResult.value);
  }

  // PRs from SQLite directly
  try {
    const db = getDb();
    const prs = getPullRequests(db, repo, 'open');
    broadcast(wss, 'prs', { prs });
  } catch { /* ignore */ }

  // Atlas graph for 3D view
  try {
    const atlasResult = await sendToDaemon('get_atlas_graph', { repo });
    broadcast(wss, 'atlas', atlasResult);
  } catch { /* ignore */ }
}

export function startPushLoop(wss: WebSocketServer, repo: string, intervalMs = 15_000): void {
  // Immediate push on first connection
  wss.on('connection', () => {
    void pushUpdate(wss, repo);
  });

  intervalHandle = setInterval(() => {
    void pushUpdate(wss, repo);
  }, intervalMs);
}

export function stopPushLoop(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
