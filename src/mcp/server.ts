import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { sendToDaemon } from './daemon-client.js';
import { registerAdditionalTools } from './tools.js';
import { registerDecisionTools } from './decision-tools.js';
import type { ConflictAlert } from '../types.js';

const server = new McpServer({
  name: 'devsync',
  version: '0.1.0',
});

// ─── Tool: devsync_context ───────────────────────────────────────────────────
server.tool(
  'devsync_context',
  'Get the team context summary for a repository. Shows who is working on what, active conflicts, and recent decisions. Use detail="micro" for a quick overview, "standard" for full PR details (default), "full" for everything including stale PRs.',
  {
    repo: z.string().describe('Repository in "owner/repo" format'),
    detail: z
      .enum(['micro', 'standard', 'full'])
      .optional()
      .default('standard')
      .describe('Level of detail'),
  },
  async ({ repo, detail }) => {
    const result = await sendToDaemon<{
      content: string;
      generated_at: number;
      data_age_seconds: number;
      sync_complete: boolean;
    }>('get_context', { repo, tier: detail });

    const ageNote =
      result.data_age_seconds > 600
        ? `\n\n_Note: Context is ${Math.floor(result.data_age_seconds / 60)} minutes old._`
        : '';

    const syncNote = !result.sync_complete
      ? '\n\n_DevSync is still performing its initial sync. Data may be incomplete._'
      : '';

    return {
      content: [
        {
          type: 'text' as const,
          text: result.content + ageNote + syncNote,
        },
      ],
    };
  },
);

// ─── Tool: devsync_conflicts ─────────────────────────────────────────────────
server.tool(
  'devsync_conflicts',
  'Get all unacknowledged conflict alerts for a repository. Conflicts occur when two open PRs touch the same files. Returns severity (low/medium/high/critical), involved authors, and contested files.',
  {
    repo: z.string().describe('Repository in "owner/repo" format'),
  },
  async ({ repo }) => {
    const result = await sendToDaemon<{
      conflicts: ConflictAlert[];
      data_age_seconds: number | null;
      sync_complete: boolean;
    }>('get_conflicts', { repo });

    if (result.conflicts.length === 0) {
      return {
        content: [{ type: 'text' as const, text: `No open conflicts detected for ${repo}.` }],
      };
    }

    const lines: string[] = [`# Conflicts for ${repo}`, ''];

    for (const c of result.conflicts) {
      const severityEmoji =
        c.severity === 'critical' ? '🔴' :
        c.severity === 'high'     ? '🟠' :
        c.severity === 'medium'   ? '🟡' : '🟢';

      lines.push(
        `${severityEmoji} **[${c.severity.toUpperCase()}]** @${c.author_a} ↔ @${c.author_b}`,
      );
      lines.push(`  PR #${c.pr_number_a} (\`${c.branch_a}\`) vs PR #${c.pr_number_b} (\`${c.branch_b}\`)`);
      lines.push(`  Files: ${c.shared_files.map((f) => `\`${f}\``).join(', ')}`);
      lines.push('');
    }

    if (!result.sync_complete) {
      lines.push('_Initial sync in progress — more conflicts may be detected shortly._');
    }

    return {
      content: [{ type: 'text' as const, text: lines.join('\n') }],
    };
  },
);

// Register remaining tools from other modules
registerAdditionalTools(server);
registerDecisionTools(server);

// ─── Start server ─────────────────────────────────────────────────────────────
export async function startMcpServer(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Keep process alive
  process.stdin.resume();
}

export { server };
