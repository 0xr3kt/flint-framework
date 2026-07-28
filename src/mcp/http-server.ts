import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { type Server, createServer } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { NextFunction, Request, Response } from "express";
import { createDevSyncMcpServer } from "./server.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7392;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_RATE_LIMIT = 300;
const TOKEN_MIN_LENGTH = 32;

type Logger = Pick<Console, "info" | "warn" | "error">;

interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActivityAt: number;
}

export interface McpHttpServerOptions {
  host?: string;
  port?: number;
  token?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  sessionTtlMs?: number;
  maxSessions?: number;
  requestsPerMinute?: number;
  serverFactory?: () => McpServer;
  logger?: Logger;
}

export interface RunningMcpHttpServer {
  host: string;
  port: number;
  url: string;
  sessionCount(): number;
  close(): Promise<void>;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function tokensMatch(actual: string, expected: string): boolean {
  return timingSafeEqual(digest(actual), digest(expected));
}

function bearerToken(req: Request): string | null {
  const value = req.header("authorization");
  if (!value?.startsWith("Bearer ")) return null;
  const token = value.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function jsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function normalizeHeader(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function validateOptions(
  options: McpHttpServerOptions,
): Required<
  Pick<
    McpHttpServerOptions,
    | "host"
    | "port"
    | "token"
    | "sessionTtlMs"
    | "maxSessions"
    | "requestsPerMinute"
    | "serverFactory"
    | "logger"
  >
> &
  Pick<McpHttpServerOptions, "allowedHosts" | "allowedOrigins"> {
  const host = options.host ?? DEFAULT_HOST;
  const token = options.token ?? process.env.DEVSYNC_MCP_TOKEN ?? "";
  const allowedHosts = options.allowedHosts;
  const port = options.port ?? DEFAULT_PORT;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const requestsPerMinute = options.requestsPerMinute ?? DEFAULT_RATE_LIMIT;

  if (token.length < TOKEN_MIN_LENGTH) {
    throw new Error(
      `DEVSYNC_MCP_TOKEN must contain at least ${TOKEN_MIN_LENGTH} characters.`,
    );
  }
  if (!isLoopbackHost(host) && (!allowedHosts || allowedHosts.length === 0)) {
    throw new Error(
      "Non-loopback MCP binding requires an explicit allowedHosts list.",
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("MCP port must be an integer between 0 and 65535.");
  }
  if (sessionTtlMs < 1_000) {
    throw new Error("MCP session TTL must be at least 1000ms.");
  }
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new Error("MCP maxSessions must be a positive integer.");
  }
  if (!Number.isInteger(requestsPerMinute) || requestsPerMinute < 1) {
    throw new Error("MCP requestsPerMinute must be a positive integer.");
  }

  return {
    host,
    port,
    token,
    allowedHosts,
    allowedOrigins: options.allowedOrigins,
    sessionTtlMs,
    maxSessions,
    requestsPerMinute,
    serverFactory: options.serverFactory ?? createDevSyncMcpServer,
    logger: options.logger ?? console,
  };
}

async function closeSession(session: Session): Promise<void> {
  await session.server.close();
}

export async function startMcpHttpServer(
  input: McpHttpServerOptions = {},
): Promise<RunningMcpHttpServer> {
  const options = validateOptions(input);
  const app = createMcpExpressApp({
    host: options.host,
    allowedHosts: options.allowedHosts,
  });
  const sessions = new Map<string, Session>();
  const rateBuckets = new Map<string, RateBucket>();
  let pendingSessions = 0;
  let closing = false;

  app.disable("x-powered-by");

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const origin = req.header("origin");
    if (
      origin &&
      options.allowedOrigins &&
      !options.allowedOrigins.includes(origin)
    ) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }

    const now = Date.now();
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    } else {
      bucket.count += 1;
      if (bucket.count > options.requestsPerMinute) {
        res.setHeader(
          "Retry-After",
          String(Math.ceil((bucket.resetAt - now) / 1000)),
        );
        res.status(429).json({ error: "Rate limit exceeded" });
        return;
      }
    }

    next();
  });

  app.get("/healthz", (_req, res) => {
    res.json({
      status: closing ? "shutting_down" : "ok",
      transport: "streamable-http",
    });
  });

  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req);
    if (!token || !tokensMatch(token, options.token)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="devsync-mcp"');
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    if (closing) {
      jsonRpcError(res, 503, -32000, "Server is shutting down");
      return;
    }

    const requestedSessionId = normalizeHeader(req.headers["mcp-session-id"]);
    const session = requestedSessionId
      ? sessions.get(requestedSessionId)
      : undefined;

    try {
      if (!session && !requestedSessionId && isInitializeRequest(req.body)) {
        if (sessions.size + pendingSessions >= options.maxSessions) {
          jsonRpcError(res, 503, -32000, "Session capacity reached");
          return;
        }

        pendingSessions += 1;
        const server = options.serverFactory();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (sessionId) => {
            sessions.set(sessionId, {
              server,
              transport,
              lastActivityAt: Date.now(),
            });
          },
        });

        transport.onerror = (error) => {
          options.logger.error("DevSync MCP transport error:", error);
        };
        transport.onclose = () => {
          const sessionId = transport.sessionId;
          if (sessionId) sessions.delete(sessionId);
        };

        try {
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (error) {
          await closeSession({
            server,
            transport,
            lastActivityAt: Date.now(),
          });
          throw error;
        } finally {
          pendingSessions -= 1;
        }
        return;
      }

      if (!session) {
        jsonRpcError(
          res,
          requestedSessionId ? 404 : 400,
          -32000,
          requestedSessionId
            ? "Unknown or expired MCP session"
            : "MCP initialization required",
        );
        return;
      }

      session.lastActivityAt = Date.now();
      await session.transport.handleRequest(req, res, req.body);
    } catch (error) {
      options.logger.error("DevSync MCP request failed:", error);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  const handleSessionRequest = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const sessionId = normalizeHeader(req.headers["mcp-session-id"]);
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) {
      jsonRpcError(res, 404, -32000, "Unknown or expired MCP session");
      return;
    }

    session.lastActivityAt = Date.now();
    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      options.logger.error("DevSync MCP session request failed:", error);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  };

  app.get("/mcp", (req, res) => {
    void handleSessionRequest(req, res);
  });
  app.delete("/mcp", (req, res) => {
    void handleSessionRequest(req, res);
  });

  const cleanupTimer = setInterval(
    () => {
      const cutoff = Date.now() - options.sessionTtlMs;
      for (const [sessionId, session] of sessions) {
        if (session.lastActivityAt >= cutoff) continue;
        sessions.delete(sessionId);
        void closeSession(session);
      }
      for (const [key, bucket] of rateBuckets) {
        if (bucket.resetAt <= Date.now()) rateBuckets.delete(key);
      }
    },
    Math.min(60_000, Math.max(1_000, Math.floor(options.sessionTtlMs / 2))),
  );
  cleanupTimer.unref();

  const httpServer = createServer(app);
  httpServer.headersTimeout = 15_000;
  httpServer.keepAliveTimeout = 65_000;
  httpServer.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(options.port, options.host);
  });

  const address = httpServer.address();
  const port =
    typeof address === "object" && address ? address.port : options.port;
  const displayHost = options.host === "::" ? "[::1]" : options.host;
  const url = `http://${displayHost}:${port}/mcp`;

  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    clearInterval(cleanupTimer);

    const activeSessions = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(activeSessions.map(closeSession));
    await closeHttpServer(httpServer);
  };

  options.logger.info(`DevSync MCP listening at ${url}`);

  return {
    host: options.host,
    port,
    url,
    sessionCount: () => sessions.size,
    close,
  };
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections();
  });
}
