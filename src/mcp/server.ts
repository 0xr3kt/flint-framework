import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ConflictAlert } from "../types.js";
import {
  briefParam,
  compact,
  formatParam,
  makePathShortener,
  maxItemsParam,
  resolveMaxItems,
  toolResult,
} from "./compact.js";
import { sendToDaemon } from "./daemon-client.js";
import { registerDecisionTools } from "./decision-tools.js";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  registerTool,
} from "./tool-contract.js";
import { registerAdditionalTools } from "./tools.js";

export function createDevSyncMcpServer(): McpServer {
  const server = new McpServer({
    name: "devsync",
    version: "0.1.0",
  });

  registerTool(
    server,
    "conflicts",
    "Open PR conflicts for this repo.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      brief: briefParam,
      max_items: maxItemsParam,
      format: formatParam,
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo, brief, max_items, format }) => {
      const result = await sendToDaemon<{
        conflicts: ConflictAlert[];
        data_age_seconds: number | null;
        sync_complete: boolean;
      }>("get_conflicts", { repo });

      const maxItems = resolveMaxItems(max_items, brief);
      const shorten = brief
        ? makePathShortener(
            result.conflicts.flatMap((conflict) => conflict.shared_files),
          )
        : (filePath: string) => filePath;

      const text =
        result.conflicts.length === 0
          ? compact(repo, "0 conflicts")
          : [
              compact(
                repo,
                `${result.conflicts.length} conflicts`,
                result.data_age_seconds !== null
                  ? `${Math.floor(result.data_age_seconds / 60)}m old`
                  : undefined,
                result.sync_complete ? undefined : "syncing",
              ),
              ...result.conflicts
                .slice(0, maxItems)
                .map((conflict) =>
                  compact(
                    conflict.severity,
                    `@${conflict.author_a}`,
                    conflict.branch_a,
                    "<->",
                    `@${conflict.author_b}`,
                    conflict.branch_b,
                    `PR #${conflict.pr_number_a}/${conflict.pr_number_b}`,
                    conflict.shared_files.slice(0, 3).map(shorten).join(", "),
                    conflict.shared_files.length > 3
                      ? `+${conflict.shared_files.length - 3} more`
                      : undefined,
                  ),
                ),
              ...(result.conflicts.length > maxItems
                ? [`+${result.conflicts.length - maxItems} more`]
                : []),
            ].join("\n");

      return toolResult(
        format,
        {
          repo,
          total: result.conflicts.length,
          data_age_seconds: result.data_age_seconds,
          sync_complete: result.sync_complete,
          items: result.conflicts,
        },
        text,
      );
    },
  );

  registerAdditionalTools(server);
  registerDecisionTools(server);

  registerTool(
    server,
    "ui",
    "Start, inspect, or stop the local DevSync UI. When a user asks to open the UI, use action=start and present the returned URL.",
    {
      action: z.enum(["start", "status", "stop"]).optional().default("start"),
      repo: z.string().optional().describe('Repository in "owner/repo" format'),
      port: z.number().int().min(0).max(65_535).optional(),
      format: formatParam,
    },
    WRITE_TOOL_ANNOTATIONS,
    async ({ action, repo, port, format }) => {
      const { getRunningWebServer, startWebServer, stopWebServer } =
        await import("../web/server/index.js");

      if (action === "status") {
        const service = getRunningWebServer();
        return toolResult(
          format,
          {
            running: Boolean(service),
            url: service?.url ?? null,
            repo: service?.repo ?? null,
          },
          service
            ? `DevSync UI is running at ${service.url}`
            : "DevSync UI is off.",
        );
      }

      if (action === "stop") {
        const service = getRunningWebServer();
        const stopped = await stopWebServer();
        return toolResult(
          format,
          {
            running: false,
            stopped,
            url: service?.url ?? null,
            repo: service?.repo ?? null,
          },
          stopped ? "DevSync UI stopped." : "DevSync UI was already off.",
        );
      }

      const existing = getRunningWebServer();
      const service = await startWebServer({
        repo,
        port,
        openBrowser: false,
      });
      return toolResult(
        format,
        {
          running: true,
          started: !existing,
          url: service.url,
          repo: service.repo,
        },
        `${existing ? "DevSync UI is already running" : "DevSync UI started"} at ${service.url}`,
      );
    },
  );

  return server;
}
