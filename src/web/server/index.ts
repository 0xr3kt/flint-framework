import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { exec } from 'node:child_process';
import { registerRoutes } from './routes.js';
import { startPushLoop, stopPushLoop } from './push.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function getRepo(): string {
  const configPath = join(process.cwd(), '.devsync', 'config.json');
  if (!existsSync(configPath)) {
    console.error('No .devsync/config.json found. Run `devsync init` first.');
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { repo: string };
  return config.repo;
}

export async function startWebServer({ port = 7391 }: { port?: number } = {}): Promise<void> {
  const repo = getRepo();
  const app = express();
  app.use(express.json());

  // REST API routes
  registerRoutes(app, repo);

  // Serve static client build (dist/web/client/)
  // When compiled, __dirname is dist/src/web/server/ so client dist is at dist/web/client/
  const clientDist = join(__dirname, '..', '..', '..', 'web', 'client');
  if (existsSync(clientDist)) {
    // Serve assets (JS/CSS) as static files
    app.use('/assets', express.static(join(clientDist, 'assets')));
    // All HTML routes — inject repo into index.html
    const injectRepo = (_req: express.Request, res: express.Response) => {
      const indexHtml = readFileSync(join(clientDist, 'index.html'), 'utf-8').replace(
        '<div id="root"></div>',
        `<script>window.__DEVSYNC_REPO__=${JSON.stringify(repo)}</script><div id="root"></div>`,
      );
      res.setHeader('Content-Type', 'text/html');
      res.send(indexHtml);
    };
    app.get('/', injectRepo);
    app.get('/{*splat}', injectRepo);
  } else {
    app.get('/', (_req, res) => {
      res.send('<h1>DevSync Web</h1><p>Run <code>npm run build:web</code> to build the client.</p>');
    });
  }

  const httpServer = createServer(app);

  // WebSocket server on same port
  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (ws) => {
    ws.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        console.error('WS client error:', err.message);
      }
    });
  });

  // Start polling loop that broadcasts to all WS clients
  startPushLoop(wss, repo);

  httpServer.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log(`DevSync web dashboard running at ${url}`);
    // Open browser
    const cmd = process.platform === 'darwin' ? `open ${url}` : `xdg-open ${url}`;
    exec(cmd, (err) => { if (err) console.log(`Open ${url} in your browser.`); });
  });

  // Graceful shutdown
  process.on('SIGTERM', () => { stopPushLoop(); httpServer.close(); process.exit(0); });
  process.on('SIGINT',  () => { stopPushLoop(); httpServer.close(); process.exit(0); });

  // Keep alive
  await new Promise(() => {});
}
