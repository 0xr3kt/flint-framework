import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { stopWebServer } from "../../web/server/index.js";
import {
  type RunningMcpHttpServer,
  startMcpHttpServer,
} from "../http-server.js";

const TOKEN = "devsync-test-token-with-at-least-32-characters";
const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const running: RunningMcpHttpServer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
  await stopWebServer();
});

async function startServer(): Promise<RunningMcpHttpServer> {
  const server = await startMcpHttpServer({
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    logger: silentLogger,
  });
  running.push(server);
  return server;
}

describe("Streamable HTTP MCP service", () => {
  it("rejects unauthenticated MCP requests", async () => {
    const server = await startServer();
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "unauthorized-test", version: "1.0.0" },
        },
      }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("completes initialize, tools/list, and tools/call over HTTP", async () => {
    const server = await startServer();
    const repoRoot = await mkdtemp(join(tmpdir(), "devsync-mcp-"));
    const client = new Client({ name: "devsync-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    });

    try {
      await client.connect(transport);
      const listed = await client.listTools();

      expect(listed.tools.length).toBeGreaterThanOrEqual(28);
      expect(listed.tools.map((tool) => tool.name)).toContain("search");
      expect(listed.tools.map((tool) => tool.name)).toContain("impact");
      expect(listed.tools.map((tool) => tool.name)).toContain("ui");
      expect(listed.tools.map((tool) => tool.name)).not.toContain(
        "devsync_search",
      );
      expect(
        listed.tools.find((tool) => tool.name === "search")?.annotations,
      ).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });

      const result = await client.callTool({
        name: "decisions",
        arguments: { repo_root: repoRoot },
      });

      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("No decisions found"),
          }),
        ]),
      );
      expect(server.sessionCount()).toBe(1);
    } finally {
      await client.close();
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("exposes an unauthenticated minimal health check", async () => {
    const server = await startServer();
    const healthUrl = new URL("/healthz", server.url);
    const response = await fetch(healthUrl);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      transport: "streamable-http",
    });
  });

  it("starts the UI on demand and returns its URL", async () => {
    const server = await startServer();
    const client = new Client({ name: "devsync-ui-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    });

    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: "ui",
        arguments: {
          action: "start",
          repo: "org/project",
          port: 0,
        },
      });
      const text = result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
      const url = text.match(/http:\/\/localhost:\d+/)?.[0];

      expect(result.isError).not.toBe(true);
      if (!url) throw new Error(`UI tool did not return a URL: ${text}`);
      expect((await fetch(url)).status).toBe(200);

      const stopped = await client.callTool({
        name: "ui",
        arguments: { action: "stop" },
      });
      expect(stopped.isError).not.toBe(true);
      expect(JSON.stringify(stopped.content)).toContain("stopped");
    } finally {
      await client.close();
    }
  });

  it("requires explicit host validation for public bindings", async () => {
    await expect(
      startMcpHttpServer({
        host: "0.0.0.0",
        port: 0,
        token: TOKEN,
        logger: silentLogger,
      }),
    ).rejects.toThrow("allowedHosts");
  });
});
