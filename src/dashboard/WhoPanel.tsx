import React, { useState, useCallback } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { sendToDaemon } from '../mcp/daemon-client.js';
import type { FileTouchEntry } from '../types.js';

interface WhoEntry extends FileTouchEntry {
  pr_title: string;
  pr_state: string;
}

interface ConflictRow {
  id: string;
  branch_a: string;
  branch_b: string;
  pr_number_a: number;
  pr_number_b: number;
  author_a: string;
  author_b: string;
  shared_files: string;
  severity: string;
}

interface WhoResult {
  file: string;
  entries: WhoEntry[];
  conflicts: ConflictRow[];
}

interface Props {
  repo: string;
  isActive: boolean;
}

function fmtAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

const SEV_COLOR: Record<string, string> = {
  critical: 'red', high: 'yellow', medium: 'yellowBright', low: 'gray',
};

export function WhoPanel({ repo, isActive }: Props) {
  const [inputActive, setInputActive] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<WhoResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runQuery = useCallback(async (file: string) => {
    const trimmed = file.trim();
    if (!trimmed) { setInputActive(false); return; }
    setInputActive(false);
    setLoading(true);
    setError(null);
    try {
      const [whoRes, conflictsRes] = await Promise.all([
        sendToDaemon<{ entries: WhoEntry[] }>('who_is_on', { repo, file: trimmed }),
        sendToDaemon<{ conflicts: ConflictRow[] }>('get_conflicts', { repo }),
      ]);
      const fileConflicts = conflictsRes.conflicts.filter((c) => {
        try { return (JSON.parse(c.shared_files) as string[]).includes(trimmed); }
        catch { return false; }
      });
      setResult({ file: trimmed, entries: whoRes.entries, conflicts: fileConflicts });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [repo]);

  // Global key handler for this panel — only active when panel is shown AND input is NOT active
  useInput((input, key) => {
    if (input === '/') { setInputActive(true); setQuery(''); return; }
    if (key.escape) { setResult(null); setQuery(''); setError(null); }
  }, { isActive: isActive && !inputActive });

  // ESC to cancel input without submitting
  useInput((_input, key) => {
    if (key.escape) { setInputActive(false); setQuery(''); }
  }, { isActive: isActive && inputActive });

  return (
    <Box flexDirection="column" paddingY={1}>
      {/* Result area */}
      {loading && (
        <Box paddingY={1}><Text color="yellow">Searching…</Text></Box>
      )}

      {error && (
        <Box><Text color="red">⚠ {error}</Text></Box>
      )}

      {result && !loading && (
        <Box flexDirection="column">
          {/* Header */}
          <Box gap={2} marginBottom={1}>
            <Text bold color="white">{result.file}</Text>
            {result.conflicts.length > 0 && (
              <Text color="red" bold>⚠ {result.conflicts.length} conflict{result.conflicts.length !== 1 ? 's' : ''}</Text>
            )}
          </Box>

          {/* Conflicts first — most important */}
          {result.conflicts.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              {result.conflicts.map((c) => (
                <Box key={c.id} flexDirection="column" marginBottom={1}>
                  <Box gap={2}>
                    <Text bold color={SEV_COLOR[c.severity] ?? 'white'}>
                      [{c.severity.toUpperCase()}]
                    </Text>
                    <Text bold>@{c.author_a}</Text>
                    <Text color="gray">PR #{c.pr_number_a}  ↔</Text>
                    <Text bold>@{c.author_b}</Text>
                    <Text color="gray">PR #{c.pr_number_b}</Text>
                  </Box>
                  <Box paddingLeft={2}>
                    <Text color="gray" dimColor>{c.branch_a}  vs  {c.branch_b}</Text>
                  </Box>
                </Box>
              ))}
            </Box>
          )}

          {/* Active PRs */}
          {result.entries.length === 0 ? (
            <Text color="green">✓ No open PRs touching this file</Text>
          ) : (
            <Box flexDirection="column" marginBottom={1}>
              <Text color="gray" dimColor>Open PRs  ({result.entries.length})</Text>
              {result.entries.map((e) => {
                const age = fmtAge(Math.floor(Date.now() / 1000) - e.updated_at);
                const delta = `+${e.additions}/-${e.deletions}`;
                const isInConflict = result.conflicts.some(
                  (c) => c.branch_a === e.branch || c.branch_b === e.branch,
                );
                return (
                  <Box key={`${e.pr_number}-${e.branch}`} gap={2} paddingLeft={1}>
                    <Text color={isInConflict ? 'red' : 'green'}>
                      {isInConflict ? '⚠' : '·'}
                    </Text>
                    <Text bold color="cyan">@{e.author_login}</Text>
                    <Text color="gray">PR #{e.pr_number}</Text>
                    <Text color="white">{e.branch}</Text>
                    <Text color="gray" dimColor>{delta}  {age}</Text>
                  </Box>
                );
              })}
            </Box>
          )}
        </Box>
      )}

      {!result && !loading && !error && (
        <Box flexDirection="column" gap={1} paddingY={1}>
          <Text color="gray">See who is working on any file.</Text>
          <Text color="gray" dimColor>Shows open PRs, conflicts, and last activity.</Text>
        </Box>
      )}

      {/* Input bar — always at bottom, activated by / */}
      <Box marginTop={1} gap={1}>
        {inputActive ? (
          <>
            <Text color="cyan">/</Text>
            <TextInput
              value={query}
              onChange={setQuery}
              onSubmit={(val) => { void runQuery(val); }}
              placeholder="src/auth/session.ts"
              focus={true}
            />
            <Text color="gray" dimColor>Enter ↵  Esc cancel</Text>
          </>
        ) : (
          <Text color="gray" dimColor>
            {result ? 'Press / for new search  · Esc clear' : 'Press / to search a file'}
          </Text>
        )}
      </Box>
    </Box>
  );
}
