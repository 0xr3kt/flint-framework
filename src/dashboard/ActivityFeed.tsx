import React from 'react';
import { Box, Text } from 'ink';
import type { PullRequest } from '../types.js';

interface ActivityFeedProps {
  prs: PullRequest[];
  repo: string;
}

function relativeTime(unixTs: number): string {
  const seconds = Math.floor(Date.now() / 1000) - unixTs;
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function activityBar(score: number): string {
  // Visual activity indicator: 0.0 to 1.0 → ░░░ to ███
  const filled = Math.round(score * 5);
  return '█'.repeat(filled) + '░'.repeat(5 - filled);
}

export function ActivityFeed({ prs, repo }: ActivityFeedProps) {
  if (prs.length === 0) {
    return (
      <Box paddingY={1}>
        <Text color="gray">No recent activity. Waiting for first sync...</Text>
      </Box>
    );
  }

  // Sort by last commit time, most recent first
  const sorted = [...prs].sort((a, b) => {
    const aTime = a.last_commit_at ?? 0;
    const bTime = b.last_commit_at ?? 0;
    return bTime - aTime;
  });

  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold color="white">Recent activity — {repo}</Text>
      <Text> </Text>

      {sorted.map((pr) => {
        const age = pr.last_commit_at ? relativeTime(pr.last_commit_at) : 'no commits';
        const isRecent = pr.last_commit_at
          ? Date.now() / 1000 - pr.last_commit_at < 3600
          : false;

        return (
          <Box key={pr.pr_number} gap={2} marginBottom={0}>
            {/* Activity bar */}
            <Text color={isRecent ? 'green' : 'gray'} dimColor={!isRecent}>
              {activityBar(pr.activity_score)}
            </Text>

            {/* Author + branch */}
            <Box minWidth={14}>
              <Text color="cyan">@{pr.author_login}</Text>
            </Box>

            {/* Branch */}
            <Box minWidth={24}>
              <Text color={isRecent ? 'white' : 'gray'} wrap="truncate-end">
                {pr.head_branch}
              </Text>
            </Box>

            {/* Age */}
            <Box minWidth={10}>
              <Text color={isRecent ? 'green' : 'gray'} dimColor={!isRecent}>
                {age}
              </Text>
            </Box>

            {/* PR title (truncated) */}
            <Text color="gray" dimColor wrap="truncate-end">
              {pr.title}
            </Text>
          </Box>
        );
      })}

      <Box marginTop={1}>
        <Text color="gray" dimColor>
          Showing {sorted.length} active PR{sorted.length > 1 ? 's' : ''}. Stale PRs hidden.
        </Text>
      </Box>
    </Box>
  );
}
