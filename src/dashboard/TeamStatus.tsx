import React from 'react';
import { Box, Text } from 'ink';
import type { PullRequest, ConflictAlert } from '../types.js';

interface TeamStatusProps {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
}

function relativeTime(unixTs: number): string {
  const seconds = Math.floor(Date.now() / 1000) - unixTs;
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function severityColor(severity: ConflictAlert['severity']): string {
  switch (severity) {
    case 'critical': return 'red';
    case 'high': return 'yellow';
    case 'medium': return 'yellowBright';
    default: return 'green';
  }
}

export function TeamStatus({ prs, conflicts }: TeamStatusProps) {
  if (prs.length === 0) {
    return (
      <Box paddingY={1} flexDirection="column">
        <Text color="gray">No active PRs found.</Text>
        <Text color="gray" dimColor>Make sure the daemon has completed its initial sync.</Text>
      </Box>
    );
  }

  // Build a conflict lookup: branch → conflicts involving that branch
  const conflictsByBranch = new Map<string, ConflictAlert[]>();
  for (const c of conflicts) {
    for (const branch of [c.branch_a, c.branch_b]) {
      if (!conflictsByBranch.has(branch)) conflictsByBranch.set(branch, []);
      conflictsByBranch.get(branch)!.push(c);
    }
  }

  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold color="white">Active PRs ({prs.length})</Text>
      <Text> </Text>
      {prs.map((pr) => {
        const branchConflicts = conflictsByBranch.get(pr.head_branch) ?? [];
        const worstSeverity = branchConflicts.reduce<ConflictAlert['severity'] | null>(
          (worst, c) => {
            const order = ['critical', 'high', 'medium', 'low'] as const;
            if (!worst) return c.severity;
            return order.indexOf(c.severity) < order.indexOf(worst) ? c.severity : worst;
          },
          null,
        );

        const conflictIndicator =
          worstSeverity === 'critical' ? '🔴' :
          worstSeverity === 'high' ? '🟠' :
          worstSeverity === 'medium' ? '🟡' :
          worstSeverity === 'low' ? '🟢' : '  ';

        const age = pr.last_commit_at ? relativeTime(pr.last_commit_at) : 'no commits';

        return (
          <Box key={pr.pr_number} flexDirection="column" marginBottom={1}>
            <Box gap={2}>
              <Text>{conflictIndicator}</Text>
              <Text bold color="cyan">@{pr.author_login}</Text>
              <Text color="white">{pr.head_branch}</Text>
              <Text color="gray">#{pr.pr_number}</Text>
              <Text color="gray" dimColor>{age}</Text>
            </Box>
            <Box paddingLeft={4}>
              <Text color="gray" wrap="truncate-end">
                {pr.title}
              </Text>
            </Box>
            {branchConflicts.length > 0 && (
              <Box paddingLeft={4}>
                {branchConflicts.slice(0, 2).map((c) => {
                  const otherAuthor = c.branch_a === pr.head_branch ? c.author_b : c.author_a;
                  return (
                    <Text key={c.id} color={severityColor(c.severity)}>
                      ⚠ conflicts with @{otherAuthor} on{' '}
                      {c.shared_files.slice(0, 2).join(', ')}
                      {c.shared_files.length > 2 ? ` +${c.shared_files.length - 2}` : ''}
                    </Text>
                  );
                })}
              </Box>
            )}
          </Box>
        );
      })}
    </Box>
  );
}
