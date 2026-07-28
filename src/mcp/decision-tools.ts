import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { writeDecision } from '../decisions/writer.js';
import { readDecisions, readAllDecisions } from '../decisions/reader.js';
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  registerTool,
} from './tool-contract.js';

export function registerDecisionTools(server: McpServer): void {

  // ─── Tool: log_decision ───────────────────────────────────────────
  registerTool(
    server,
    'log_decision',
    'Log an architectural or process decision for the team. Decisions are stored in .devsync/decisions/ as individual JSON files (one per decision — no merge conflicts). They persist across sessions and are included in team context summaries.',
    {
      repo_root: z
        .string()
        .optional()
        .default(process.cwd())
        .describe('Absolute path to repo root. Defaults to current working directory.'),
      author: z.string().describe('GitHub username of the person logging this decision'),
      type: z
        .enum(['architecture', 'rejected-approach', 'constraint', 'process', 'dependency'])
        .describe('Category of decision'),
      title: z.string().max(100).describe('Short title (max 100 chars)'),
      body: z
        .string()
        .max(2000)
        .describe('Full explanation with rationale (max 2000 chars)'),
      pr_number: z.number().optional().describe('Related PR number if applicable'),
      branch: z.string().optional().describe('Related branch name if applicable'),
      files: z.array(z.string()).optional().describe('Related file paths'),
      supersedes: z
        .array(z.string())
        .optional()
        .describe('IDs of decisions this one replaces'),
      private: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true, stored locally only and never committed to git'),
    },
    WRITE_TOOL_ANNOTATIONS,
    async ({ repo_root, author, type, title, body, pr_number, branch, files, supersedes, private: isPrivate }) => {
      try {
        const filePath = writeDecision(
          {
            author,
            type,
            title,
            body,
            context:
              pr_number || branch || files
                ? { pr_number, branch, files }
                : undefined,
            supersedes,
            private: isPrivate,
          },
          repo_root,
        );

        const storageNote = isPrivate
          ? ' (stored locally, not committed)'
          : ' (stored in .devsync/decisions/, commit to share with team)';

        return {
          content: [
            {
              type: 'text' as const,
              text: `Decision logged${storageNote}:\n**${title}**\n\nFile: \`${filePath}\``,
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to log decision: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  // ─── Tool: decisions ──────────────────────────────────────────────
  registerTool(
    server,
    'decisions',
    'Read team decisions from .devsync/decisions/. Returns active (non-superseded, non-expired) decisions. Use type filter to narrow by category. Use include_all to see full history.',
    {
      repo_root: z
        .string()
        .optional()
        .default(process.cwd())
        .describe('Absolute path to repo root'),
      type: z
        .enum(['architecture', 'rejected-approach', 'constraint', 'process', 'dependency'])
        .optional()
        .describe('Filter by decision type'),
      include_all: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include superseded and expired decisions (full audit log)'),
      limit: z.number().optional().default(20).describe('Maximum decisions to return'),
    },
    READ_ONLY_TOOL_ANNOTATIONS,
    async ({ repo_root, type, include_all, limit }) => {
      const decisions = include_all
        ? readAllDecisions(repo_root)
        : readDecisions(repo_root, { type, limit });

      if (decisions.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No decisions found. Log one with `log_decision`.',
            },
          ],
        };
      }

      const lines: string[] = [`# Team Decisions (${decisions.length})`, ''];

      for (const d of decisions) {
        const status = d.status !== 'proposed' ? ` [${d.status}]` : '';
        const date = new Date(d.timestamp).toLocaleDateString();
        lines.push(`## ${d.title}${status}`);
        lines.push(`_${d.type} · @${d.author} · ${date}_`);
        lines.push('');
        lines.push(d.body);
        if (d.context?.files?.length) {
          lines.push(`\nRelated files: ${d.context.files.map((f) => `\`${f}\``).join(', ')}`);
        }
        if (d.supersedes?.length) {
          lines.push(`\nSupersedes: ${d.supersedes.join(', ')}`);
        }
        lines.push('\n---\n');
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );
}
