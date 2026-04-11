import React from 'react';
import { Box, Text } from 'ink';
import type { ConflictAlert } from '../types.js';

interface ConflictListProps {
  conflicts: ConflictAlert[];
}

function relativeTime(unixTs: number): string {
  const seconds = Math.floor(Date.now() / 1000) - unixTs;
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

const SEVERITY_CONFIG = {
  critical: { emoji: '🔴', color: 'red' as const,          label: 'CRITICAL' },
  high:     { emoji: '🟠', color: 'yellow' as const,       label: 'HIGH' },
  medium:   { emoji: '🟡', color: 'yellowBright' as const, label: 'MEDIUM' },
  low:      { emoji: '🟢', color: 'green' as const,        label: 'LOW' },
};

export function ConflictList({ conflicts }: ConflictListProps) {
  if (conflicts.length === 0) {
    return (
      <Box paddingY={1} flexDirection="column">
        <Text color="green">✓ No conflicts detected.</Text>
        <Text color="gray" dimColor>Your team is in sync!</Text>
      </Box>
    );
  }

  // Sort by severity: critical first
  const severityOrder = ['critical', 'high', 'medium', 'low'] as const;
  const sorted = [...conflicts].sort(
    (a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity),
  );

  const criticalCount = conflicts.filter((c) => c.severity === 'critical').length;
  const highCount = conflicts.filter((c) => c.severity === 'high').length;

  return (
    <Box flexDirection="column" paddingY={1}>
      <Box gap={3} marginBottom={1}>
        <Text bold color="white">
          {conflicts.length} conflict{conflicts.length > 1 ? 's' : ''}
        </Text>
        {criticalCount > 0 && <Text color="red">{criticalCount} critical</Text>}
        {highCount > 0 && <Text color="yellow">{highCount} high</Text>}
      </Box>

      {sorted.map((c) => {
        const cfg = SEVERITY_CONFIG[c.severity];
        return (
          <Box key={c.id} flexDirection="column" marginBottom={2}>
            {/* Title row */}
            <Box gap={2}>
              <Text>{cfg.emoji}</Text>
              <Text bold color={cfg.color}>[{cfg.label}]</Text>
              <Text bold color="cyan">@{c.author_a}</Text>
              <Text color="gray">↔</Text>
              <Text bold color="cyan">@{c.author_b}</Text>
              <Text color="gray" dimColor>{relativeTime(c.detected_at)}</Text>
            </Box>

            {/* Branch info */}
            <Box paddingLeft={4}>
              <Text color="gray">
                PR #{c.pr_number_a}{' '}
                <Text color="white">`{c.branch_a}`</Text>
                {' '}vs PR #{c.pr_number_b}{' '}
                <Text color="white">`{c.branch_b}`</Text>
              </Text>
            </Box>

            {/* Files */}
            <Box paddingLeft={4}>
              <Text color="gray">Files: </Text>
              {c.shared_files.slice(0, 4).map((f, i) => (
                <Text key={f} color="white">
                  {i > 0 ? ', ' : ''}`{f}`
                </Text>
              ))}
              {c.shared_files.length > 4 && (
                <Text color="gray"> +{c.shared_files.length - 4} more</Text>
              )}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}
