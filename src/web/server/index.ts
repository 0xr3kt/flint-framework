import { exec } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { startPushLoop, stopPushLoop } from "./push.js";
import { registerRoutes } from "./routes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface WebServerOptions {
  host?: string;
  port?: number;
  repo?: string;
  openBrowser?: boolean;
}

export interface RunningWebServer {
  host: string;
  port: number;
  repo: string;
  url: string;
  close(): Promise<void>;
}

let runningWebServer: RunningWebServer | null = null;
let startingWebServer: Promise<RunningWebServer> | null = null;

function getRepo(explicitRepo?: string): string {
  if (explicitRepo) return explicitRepo;

  const configPath = join(process.cwd(), ".devsync", "config.json");
  if (!existsSync(configPath)) {
    throw new Error("No .devsync/config.json found. Run `devsync init` first.");
  }
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
    repo: string;
  };
  return config.repo;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections();
  });
}

async function launchWebServer(
  options: WebServerOptions,
): Promise<RunningWebServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 7391;
  const repo = getRepo(options.repo);
  const app = express();
  app.use(express.json());

  // REST API routes
  registerRoutes(app, repo);

  // Serve static client build (dist/web/client/)
  // When compiled, __dirname is dist/src/web/server/ so client dist is at dist/web/client/
  const clientDist = join(__dirname, "..", "..", "..", "web", "client");
  if (existsSync(clientDist)) {
    // Serve assets (JS/CSS) as static files
    app.use("/assets", express.static(join(clientDist, "assets")));
    // All HTML routes — inject repo into index.html
    const injectRepo = (_req: express.Request, res: express.Response) => {
      const indexHtml = readFileSync(
        join(clientDist, "index.html"),
        "utf-8",
      ).replace(
        '<div id="root"></div>',
        `<script>window.__DEVSYNC_REPO__=${JSON.stringify(repo)}</script><div id="root"></div>`,
      );
      res.setHeader("Content-Type", "text/html");
      res.send(indexHtml);
    };
    // SPA routes — must NOT match /api/* or /ws or /assets/*
    app.get("/", injectRepo);
    app.use(
      (
        req: express.Request,
        res: express.Response,
        next: express.NextFunction,
      ) => {
        if (
          req.path.startsWith("/api/") ||
          req.path.startsWith("/ws") ||
          req.path.startsWith("/assets/")
        ) {
          next();
          return;
        }
        injectRepo(req, res);
      },
    );
  } else {
    app.get("/", (_req, res) => {
      res.send(
        "<h1>DevSync Web</h1><p>Run <code>npm run build:web</code> to build the client.</p>",
      );
    });
  }

  const httpServer = createServer(app);

  // WebSocket server on same port
  const wss = new WebSocketServer({ server: httpServer });

  wss.on("connection", (ws) => {
    ws.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") {
        console.error("WS client error:", err.message);
      }
    });
  });

  // Start polling loop that broadcasts to all WS clients
  startPushLoop(wss, repo);

  try {
    await listen(httpServer, requestedPort, host);
  } catch (error) {
    stopPushLoop();
    wss.close();
    throw error;
  }

  const address = httpServer.address();
  const port =
    typeof address === "object" && address ? address.port : requestedPort;
  const displayHost = host === "127.0.0.1" ? "localhost" : host;
  const url = `http://${displayHost}:${port}`;
  let closed = false;

  const service: RunningWebServer = {
    host,
    port,
    repo,
    url,
    close: async () => {
      if (closed) return;
      closed = true;
      stopPushLoop();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await closeServer(httpServer);
      if (runningWebServer === service) runningWebServer = null;
    },
  };

  runningWebServer = service;
  console.log(`DevSync web dashboard running at ${url}`);

  if (options.openBrowser) {
    const cmd =
      process.platform === "darwin" ? `open ${url}` : `xdg-open ${url}`;
    exec(cmd, (error) => {
      if (error) console.log(`Open ${url} in your browser.`);
    });
  }

  return service;
}

export function getRunningWebServer(): RunningWebServer | null {
  return runningWebServer;
}

function assertCompatibleRuntime(
  service: RunningWebServer,
  options: WebServerOptions,
): void {
  if (options.repo && options.repo !== service.repo) {
    throw new Error(
      `DevSync UI is already serving ${service.repo} at ${service.url}.`,
    );
  }
  if (
    options.port !== undefined &&
    options.port !== 0 &&
    options.port !== service.port
  ) {
    throw new Error(`DevSync UI is already running at ${service.url}.`);
  }
}

export async function startWebServer(
  options: WebServerOptions = {},
): Promise<RunningWebServer> {
  if (runningWebServer) {
    assertCompatibleRuntime(runningWebServer, options);
    return runningWebServer;
  }

  if (startingWebServer) {
    const service = await startingWebServer;
    assertCompatibleRuntime(service, options);
    return service;
  }

  startingWebServer = launchWebServer(options).finally(() => {
    startingWebServer = null;
  });
  return startingWebServer;
}

export async function stopWebServer(): Promise<boolean> {
  if (startingWebServer) await startingWebServer;
  if (!runningWebServer) return false;
  await runningWebServer.close();
  return true;
}
