import React, { useState, useCallback } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { sendToDaemon } from '../mcp/daemon-client.js';
import { readDecisions } from '../decisions/reader.js';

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

interface WhoEntry {
  file_path: string;
  branch: string;
  pr_number: number;
  author_login: string;
  additions: number;
  deletions: number;
  updated_at: number;
  pr_title: string;
  is_stale: number;
  activity_score: number;
}

interface PreflightResult {
  path: string;
  conflicts: Array<ConflictRow & { matchingFiles: string[] }>;
  others: WhoEntry[];
  decisions: Array<{ title: string; author: string; ageSeconds: number }>;
  dataAge: number | null;
}

interface Props {
  repo: string;
  isActive: boolean;
}

function fmtAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

const SEV_COLOR: Record<string, string> = {
  critical: 'red', high: 'yellow', medium: 'yellowBright', low: 'gray',
};

export function BeforePanel({ repo, isActive }: Props) {
  const [inputActive, setInputActive] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PreflightResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runCheck = useCallback(async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) { setInputActive(false); return; }
    setInputActive(false);
    setLoading(true);
    setError(null);
    try {
      const [conflictsRes, whoRes] = await Promise.all([
        sendToDaemon<{ conflicts: ConflictRow[]; data_age_seconds: number | null }>('get_conflicts', { repo }),
        sendToDaemon<{ entries: WhoEntry[] }>('who_is_on_paths', { repo, paths: [trimmed] }),
      ]);

      // Conflicts touching this path
      const relevantConflicts = conflictsRes.conflicts
        .map((c) => {
          const files = (() => { try { return JSON.parse(c.shared_files) as string[]; } catch { return []; } })();
          const matching = files.filter((f) => f.startsWith(trimmed) || f === trimmed);
          return { ...c, matchingFiles: matching };
        })
        .filter((c) => c.matchingFiles.length > 0)
        .sort((a, b) => {
          const order = ['critical', 'high', 'medium', 'low'] as const;
          return order.indexOf(a.severity as never) - order.indexOf(b.severity as never);
        });

      // Others active here (dedup by branch, exclude stale)
      const seen = new Set<string>();
      const others = whoRes.entries.filter((e) => {
        if (e.is_stale !== 0 || seen.has(e.branch)) return false;
        seen.add(e.branch);
        return true;
      });

      // Team decisions for this path
      const decisions = readDecisions(process.cwd(), { limit: 30 })
        .filter((d) => {
          if (!d.context?.files?.length) return false;
          return d.context.files.some(
            (f: string) => f.startsWith(trimmed) || f === trimmed || trimmed.startsWith(f),
          );
        })
        .slice(0, 4)
        .map((d) => ({
          title: d.title,
          author: d.author,
          ageSeconds: Math.floor((Date.now() - new Date(d.timestamp).getTime()) / 1000),
        }));

      setResult({
        path: trimmed,
        conflicts: relevantConflicts,
        others,
        decisions,
        dataAge: conflictsRes.data_age_seconds,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [repo]);

  useInput((input, key) => {
    if (input === '/') { setInputActive(true); setQuery(''); return; }
    if (key.escape) { setResult(null); setQuery(''); setError(null); }
  }, { isActive: isActive && !inputActive });

  useInput((_input, key) => {
    if (key.escape) { setInputActive(false); setQuery(''); }
  }, { isActive: isActive && inputActive });

  const allClear = result && result.conflicts.length === 0 && result.others.length === 0;

  return (
    <Box flexDirection="column" paddingY={1}>
      {loading && (
        <Box paddingY={1}><Text color="yellow">Checking…</Text></Box>
      )}

      {error && <Box><Text color="red">⚠ {error}</Text></Box>}

      {result && !loading && (
        <Box flexDirection="column">
          {/* Header line */}
          <Box gap={2} marginBottom={1}>
            <Text bold>⚡ {result.path}</Text>
            {allClear
              ? <Text color="green">— all clear</Text>
              : <Text color="yellow">— {result.conflicts.length} conflict{result.conflicts.length !== 1 ? 's' : ''}{result.others.length > 0 ? `, ${result.others.length} active` : ''}</Text>
            }
          </Box>

          {/* Conflicts */}
          {result.conflicts.length === 0 ? (
            <Text color="green">✓ No conflicts with any open PR</Text>
          ) : (
            <Box flexDirection="column" marginBottom={1}>
              {result.conflicts.map((c) => (
                <Box key={c.id} flexDirection="column" marginBottom={1}>
                  <Box gap={2}>
                    <Text bold color={SEV_COLOR[c.severity] ?? 'white'}>[{c.severity.toUpperCase()}]</Text>
                    <Text>@{c.author_a}</Text>
                    <Text color="gray">PR #{c.pr_number_a}  ↔</Text>
                    <Text>@{c.author_b}</Text>
                    <Text color="gray">PR #{c.pr_number_b}</Text>
                  </Box>
                  <Box paddingLeft={2} flexDirection="column">
                    {c.matchingFiles.slice(0, 3).map((f) => (
                      <Text key={f} color="gray" dimColor>· {f}</Text>
                    ))}
                    {c.matchingFiles.length > 3 && (
                      <Text color="gray" dimColor>· …+{c.matchingFiles.length - 3} more files</Text>
                    )}
                  </Box>
                </Box>
              ))}
            </Box>
          )}

          {/* Others (non-conflicting) */}
          {result.others.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Text color="gray" dimColor>Also active here (no conflict)</Text>
              {result.others.map((e) => (
                <Box key={e.branch} gap={2} paddingLeft={1}>
                  <Text color="yellow">→</Text>
                  <Text bold color="cyan">@{e.author_login}</Text>
                  <Text color="gray">PR #{e.pr_number}</Text>
                  <Text color="gray">{e.branch}</Text>
                  <Text color="gray" dimColor>
                    {fmtAge(Math.floor(Date.now() / 1000) - e.updated_at)}
                  </Text>
                </Box>
              ))}
            </Box>
          )}

          {/* Decisions */}
          {result.decisions.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Text color="cyan" dimColor>Team decisions for this path</Text>
              {result.decisions.map((d, i) => (
                <Box key={i} gap={1} paddingLeft={1}>
                  <Text color="cyan">ℹ</Text>
                  <Text>{d.title}</Text>
                  <Text color="gray" dimColor>@{d.author}  {fmtAge(d.ageSeconds)}</Text>
                </Box>
              ))}
            </Box>
          )}

          {/* Data age */}
          {result.dataAge !== null && result.dataAge > 300 && (
            <Text color={result.dataAge > 1800 ? 'yellow' : 'gray'} dimColor>
              {result.dataAge > 1800 ? '⚠ ' : ''}Data is {fmtAge(result.dataAge)} old
              {result.dataAge > 1800 ? ' — run devsync sync' : ''}
            </Text>
          )}
        </Box>
      )}

      {!result && !loading && !error && (
        <Box flexDirection="column" gap={1} paddingY={1}>
          <Text color="gray">Pre-flight check before editing a file or directory.</Text>
          <Text color="gray" dimColor>Shows conflicts, who else is active, and team decisions.</Text>
        </Box>
      )}

      {/* Command bar */}
      <Box marginTop={1} gap={1}>
        {inputActive ? (
          <>
            <Text color="cyan">/</Text>
            <TextInput
              value={query}
              onChange={setQuery}
              onSubmit={(val) => { void runCheck(val); }}
              placeholder="src/auth/  or  src/api/routes.ts"
              focus={true}
            />
            <Text color="gray" dimColor>Enter ↵  Esc cancel</Text>
          </>
        ) : (
          <Text color="gray" dimColor>
            {result ? 'Press / to check another path  · Esc clear' : 'Press / to check a path'}
          </Text>
        )}
      </Box>
    </Box>
  );
}
