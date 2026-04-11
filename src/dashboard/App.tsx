import React, { useState, useEffect, useCallback } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { useDaemon } from './hooks/useDaemon.js';
import { sendToDaemon } from '../mcp/daemon-client.js';
import { readDecisions } from '../decisions/reader.js';
import type { ConflictAlert, PullRequest } from '../types.js';
import type { HotZone } from './hooks/useDaemon.js';

type Tab = 'overview' | 'conflicts' | 'who' | 'before';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'conflicts', label: 'Conflicts' },
  { id: 'who', label: 'Who' },
  { id: 'before', label: 'Before' },
];

interface AppProps { repo: string }

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function bar(count: number, max: number, width = 8): string {
  const filled = Math.max(1, Math.round((count / max) * width));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

const SEV: Record<string, { color: string; dot: string }> = {
  critical: { color: 'red',         dot: '🔴' },
  high:     { color: 'yellow',      dot: '🟠' },
  medium:   { color: 'yellowBright',dot: '🟡' },
  low:      { color: 'gray',        dot: '🟢' },
};

function parseFiles(raw: string | string[]): string[] {
  if (Array.isArray(raw)) return raw;
  try { return JSON.parse(raw) as string[]; } catch { return []; }
}

// ── Tab 1: Overview ───────────────────────────────────────────────────────────

function Overview({
  prs, conflicts, hotmap, currentBranch,
}: {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  hotmap: HotZone[];
  currentBranch: string | null;
}) {
  const sevOrder: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  const mine = currentBranch
    ? conflicts.filter(c => c.branch_a === currentBranch || c.branch_b === currentBranch)
    : [];
  const others = conflicts.filter(c => !mine.includes(c));
  const allConflicts = [...mine, ...others].sort((a,b) => sevOrder[a.severity]! - sevOrder[b.severity]!);

  const myPr = prs.find(p => p.head_branch === currentBranch);
  const conflictedBranches = new Set(conflicts.flatMap(c => [c.branch_a, c.branch_b]));
  const otherPrs = prs.filter(p => p.head_branch !== currentBranch);
  const activePrs = otherPrs.filter(p => !p.is_stale);
  const stalePrs  = otherPrs.filter(p => !!p.is_stale);
  const maxPrs = hotmap[0]?.pr_count ?? 1;

  return (
    <Box flexDirection="column" paddingY={1}>

      {/* ALERTS — only if conflicts exist */}
      {allConflicts.length > 0 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color="red">⚠  ALERTS  ({allConflicts.length})</Text>
          {allConflicts.slice(0, 4).map(c => {
            const isMine = c.branch_a === currentBranch || c.branch_b === currentBranch;
            const opponent = isMine ? (c.branch_a === currentBranch ? c.author_b : c.author_a) : null;
            const files = parseFiles(c.shared_files as unknown as string);
            const dirs = [...new Set(files.map(f => f.split('/').slice(0,2).join('/')))];
            const summary = dirs.slice(0,2).join(', ') + (dirs.length > 2 ? ` +${dirs.length-2}` : '');
            return (
              <Box key={c.id} gap={2} paddingLeft={2}>
                <Text bold color={SEV[c.severity]?.color}>{c.severity.toUpperCase().padEnd(8)}</Text>
                {isMine
                  ? <Text><Text bold color="cyan">you</Text><Text color="gray"> ↔ @{opponent}  </Text><Text color="gray" dimColor>{summary}</Text></Text>
                  : <Text><Text color="white">@{c.author_a}</Text><Text color="gray"> ↔ @{c.author_b}  </Text><Text color="gray" dimColor>{summary}</Text></Text>
                }
              </Box>
            );
          })}
          {allConflicts.length > 4 && <Box paddingLeft={2}><Text color="gray" dimColor>…+{allConflicts.length-4} more</Text></Box>}
        </Box>
      )}

      {/* YOU */}
      {currentBranch && currentBranch !== 'HEAD' && (
        <Box flexDirection="column" marginBottom={1}>
          <Box gap={2}>
            <Text bold color="cyan">YOU</Text>
            <Text bold>{currentBranch}</Text>
            {myPr ? <Text color="gray">PR #{myPr.pr_number}</Text> : <Text color="gray" dimColor>no PR yet</Text>}
          </Box>
          <Box paddingLeft={4}>
            {mine.length === 0
              ? <Text color="green">✓ No conflicts</Text>
              : mine.map(c => {
                  const opp = c.branch_a === currentBranch ? c.author_b : c.author_a;
                  const oppPr = c.branch_a === currentBranch ? c.pr_number_b : c.pr_number_a;
                  const files = parseFiles(c.shared_files as unknown as string);
                  return (
                    <Text key={c.id} color={SEV[c.severity]?.color ?? 'yellow'}>
                      ⚠ {c.severity} — @{opp} PR#{oppPr}  {files.slice(0,2).join(', ')}{files.length>2?` +${files.length-2}`:''}
                    </Text>
                  );
                })
            }
          </Box>
        </Box>
      )}

      {/* TEAM */}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color="white">TEAM  <Text color="gray" dimColor>{activePrs.length} active{stalePrs.length > 0 ? `, ${stalePrs.length} stale` : ''}</Text></Text>
        {activePrs.length === 0 && <Box paddingLeft={2}><Text color="gray" dimColor>No active PRs</Text></Box>}
        {activePrs.map(pr => {
          const hasConflict = conflictedBranches.has(pr.head_branch);
          const age = pr.last_commit_at ? fmtAge(Math.floor(Date.now()/1000) - pr.last_commit_at) : '?';
          const branch = pr.head_branch.length > 32 ? pr.head_branch.slice(0,30)+'…' : pr.head_branch;
          return (
            <Box key={pr.pr_number} gap={2} paddingLeft={1}>
              <Text color={hasConflict ? 'red' : 'green'}>{hasConflict ? '⚠' : '·'}</Text>
              <Text bold color="cyan">@{pr.author_login}</Text>
              <Text color="white">{branch}</Text>
              <Text color="gray">#{pr.pr_number}</Text>
              <Text color="gray" dimColor>{age}</Text>
            </Box>
          );
        })}
        {stalePrs.length > 0 && (
          <>
            <Box paddingLeft={1}><Text color="gray" dimColor>── stale ──</Text></Box>
            {stalePrs.slice(0,2).map(pr => {
              const age = pr.last_commit_at ? fmtAge(Math.floor(Date.now()/1000) - pr.last_commit_at) : '?';
              return (
                <Box key={pr.pr_number} gap={2} paddingLeft={1}>
                  <Text color="gray" dimColor>· @{pr.author_login}  {pr.head_branch.slice(0,28)}  #{pr.pr_number}  {age}</Text>
                </Box>
              );
            })}
            {stalePrs.length > 2 && <Box paddingLeft={2}><Text color="gray" dimColor>…+{stalePrs.length-2} more</Text></Box>}
          </>
        )}
      </Box>

      {/* HOT ZONES */}
      {hotmap.length > 0 && (
        <Box flexDirection="column">
          <Text bold color="white">HOT ZONES</Text>
          {hotmap.map(z => (
            <Box key={z.dir} gap={2} paddingLeft={1}>
              <Text color="gray">{z.dir.padEnd(26)}</Text>
              <Text color={z.conflict_severity ? (SEV[z.conflict_severity]?.color ?? 'gray') : 'green'}>
                {bar(z.pr_count, maxPrs)}
              </Text>
              <Text color="gray" dimColor>{z.pr_count} PR{z.pr_count!==1?'s':''}</Text>
              <Text>{z.conflict_severity ? SEV[z.conflict_severity]?.dot ?? '🟢' : '🟢'}</Text>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
}

// ── Tab 2: Conflicts ──────────────────────────────────────────────────────────

function ConflictsTab({ conflicts, currentBranch }: { conflicts: ConflictAlert[]; currentBranch: string | null }) {
  if (conflicts.length === 0) {
    return (
      <Box paddingY={2} flexDirection="column">
        <Text color="green">✓ No conflicts detected</Text>
        <Text color="gray" dimColor>All open PRs are touching different files.</Text>
      </Box>
    );
  }

  const sevOrder: Record<string,number> = { critical:0, high:1, medium:2, low:3 };
  const sorted = [...conflicts].sort((a,b) => sevOrder[a.severity]! - sevOrder[b.severity]!);

  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold color="white">{conflicts.length} conflict{conflicts.length!==1?'s':''} detected</Text>
      <Text> </Text>
      {sorted.map(c => {
        const isMine = c.branch_a === currentBranch || c.branch_b === currentBranch;
        const files = parseFiles(c.shared_files as unknown as string);
        return (
          <Box key={c.id} flexDirection="column" marginBottom={1}>
            <Box gap={2}>
              <Text bold color={SEV[c.severity]?.color}>[{c.severity.toUpperCase()}]</Text>
              {isMine && <Text bold color="cyan">[YOURS]</Text>}
              <Text bold>@{c.author_a}</Text><Text color="gray">PR#{c.pr_number_a}  ↔</Text>
              <Text bold>@{c.author_b}</Text><Text color="gray">PR#{c.pr_number_b}</Text>
            </Box>
            <Box paddingLeft={2} flexDirection="column">
              <Text color="gray" dimColor>{c.branch_a}  vs  {c.branch_b}</Text>
              <Text color="gray" dimColor>
                {files.slice(0,4).join('  ·  ')}{files.length>4?`  +${files.length-4} more`:''}
              </Text>
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}

// ── Tab 3 & 4: Search panels (Who / Before) ───────────────────────────────────

interface SearchEntry { branch:string; pr_number:number; author_login:string; additions:number; deletions:number; updated_at:number }
interface SearchOther { branch:string; pr_number:number; author_login:string; updated_at:number; is_stale:number }
interface SearchResult {
  path: string;
  entries: SearchEntry[];
  conflicts: ConflictAlert[];
  decisions: Array<{ title:string; author:string; ageSeconds:number }>;
  others: SearchOther[];
}

function SearchPanel({
  repo,
  mode,
  isActive,
}: {
  repo: string;
  mode: 'who' | 'before';
  isActive: boolean;
}) {
  const [inputActive, setInputActive] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (path: string) => {
    const trimmed = path.trim();
    if (!trimmed) { setInputActive(false); return; }
    setInputActive(false);
    setLoading(true);
    setError(null);
    try {
      const [whoRes, conflictsRes] = await Promise.all([
        sendToDaemon<{ entries: SearchEntry[] }>('who_is_on', { repo, file: trimmed }),
        sendToDaemon<{ conflicts: ConflictAlert[] }>('get_conflicts', { repo }),
      ]);
      const fileConflicts = conflictsRes.conflicts.filter(c => {
        const files = parseFiles(c.shared_files as unknown as string);
        return files.some(f => f.startsWith(trimmed) || f === trimmed);
      });

      let others: SearchOther[] = [];
      if (mode === 'before') {
        const whoPathRes = await sendToDaemon<{ entries: SearchOther[] }>('who_is_on_paths', { repo, paths: [trimmed] });
        const seen = new Set<string>();
        others = whoPathRes.entries.filter((e: SearchOther) => {
          if (e.is_stale !== 0 || seen.has(e.branch)) return false;
          seen.add(e.branch);
          return true;
        });
      }

      const decisions = mode === 'before'
        ? readDecisions(process.cwd(), { limit: 20 })
            .filter(d => d.context?.files?.some((f: string) => f.startsWith(trimmed) || trimmed.startsWith(f)))
            .slice(0,3)
            .map(d => ({ title: d.title, author: d.author, ageSeconds: Math.floor((Date.now()-new Date(d.timestamp).getTime())/1000) }))
        : [];

      setResult({ path: trimmed, entries: whoRes.entries, conflicts: fileConflicts, decisions, others });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [repo, mode]);

  useInput((input, key) => {
    if (input === '/') { setInputActive(true); setQuery(''); return; }
    if (key.escape) { setResult(null); setError(null); }
  }, { isActive: isActive && !inputActive });

  useInput((_i, key) => {
    if (key.escape) { setInputActive(false); setQuery(''); }
  }, { isActive: isActive && inputActive });

  const placeholder = mode === 'who' ? 'src/auth/session.ts' : 'src/auth/  or  src/api/routes.ts';
  const hint = mode === 'who' ? 'See who has open PRs on a file' : 'Pre-flight check before editing';

  return (
    <Box flexDirection="column" paddingY={1}>
      {/* Result */}
      {loading && <Text color="yellow">Searching…</Text>}
      {error && <Text color="red">⚠ {error}</Text>}

      {result && !loading && (
        <Box flexDirection="column">
          <Box gap={2} marginBottom={1}>
            <Text bold color="white">{result.path}</Text>
            {result.conflicts.length > 0
              ? <Text bold color="red">⚠ {result.conflicts.length} conflict{result.conflicts.length!==1?'s':''}</Text>
              : result.entries.length === 0
                ? <Text color="green">✓ nobody else here</Text>
                : null
            }
          </Box>

          {result.conflicts.map(c => {
            const files = parseFiles(c.shared_files as unknown as string);
            const matching = files.filter(f => f.startsWith(result.path) || f === result.path);
            return (
              <Box key={c.id} flexDirection="column" marginBottom={1}>
                <Box gap={2}>
                  <Text bold color={SEV[c.severity]?.color}>[{c.severity.toUpperCase()}]</Text>
                  <Text>@{c.author_a} PR#{c.pr_number_a}</Text>
                  <Text color="gray">↔</Text>
                  <Text>@{c.author_b} PR#{c.pr_number_b}</Text>
                </Box>
                {matching.slice(0,3).map(f => <Box key={f} paddingLeft={2}><Text color="gray" dimColor>· {f}</Text></Box>)}
              </Box>
            );
          })}

          {result.entries.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Text color="gray" dimColor>Open PRs  ({result.entries.length})</Text>
              {result.entries.map(e => {
                const inConflict = result.conflicts.some(c => c.branch_a===e.branch||c.branch_b===e.branch);
                return (
                  <Box key={e.pr_number} gap={2} paddingLeft={1}>
                    <Text color={inConflict ? 'red' : 'green'}>{inConflict ? '⚠' : '·'}</Text>
                    <Text bold color="cyan">@{e.author_login}</Text>
                    <Text color="gray">PR #{e.pr_number}</Text>
                    <Text>{e.branch}</Text>
                    <Text color="gray" dimColor>+{e.additions}/-{e.deletions}  {fmtAge(Math.floor(Date.now()/1000)-e.updated_at)}</Text>
                  </Box>
                );
              })}
            </Box>
          )}

          {result.others.filter(e => !result.entries.some(x => x.branch===e.branch)).map(e => (
            <Box key={e.branch} gap={2} paddingLeft={1}>
              <Text color="yellow">→</Text>
              <Text bold color="cyan">@{e.author_login}</Text>
              <Text color="gray">PR #{e.pr_number}</Text>
              <Text color="gray">{e.branch}</Text>
              <Text color="gray" dimColor>{fmtAge(Math.floor(Date.now()/1000)-e.updated_at)}</Text>
            </Box>
          ))}

          {result.decisions.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text color="cyan" dimColor>Team decisions</Text>
              {result.decisions.map((d,i) => (
                <Box key={i} gap={1} paddingLeft={1}>
                  <Text color="cyan">ℹ</Text>
                  <Text>{d.title}</Text>
                  <Text color="gray" dimColor>@{d.author}  {fmtAge(d.ageSeconds)}</Text>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )}

      {!result && !loading && !error && (
        <Box flexDirection="column" paddingY={1}>
          <Text color="gray">{hint}</Text>
          <Text color="gray" dimColor>Press / to search</Text>
        </Box>
      )}

      {/* Input bar */}
      <Box marginTop={1} gap={1}>
        {inputActive ? (
          <>
            <Text color="cyan">/</Text>
            <TextInput value={query} onChange={setQuery} onSubmit={val => { void run(val); }} placeholder={placeholder} focus={true} />
            <Text color="gray" dimColor>↵ search  Esc cancel</Text>
          </>
        ) : (
          <Text color="gray" dimColor>{result ? 'Press / for new search  · Esc clear' : 'Press / to search'}</Text>
        )}
      </Box>
    </Box>
  );
}

// ── Main App ──────────────────────────────────────────────────────────────────

export function App({ repo }: AppProps) {
  const { exit } = useApp();
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  const d = useDaemon(repo);
  const isTTY = process.stdin.isTTY === true;

  // Global shortcuts — number keys always work
  useInput((input, key) => {
    if ((key.ctrl && input === 'c') || input === 'q') { exit(); return; }
    if (key.tab) {
      const idx = TABS.findIndex(t => t.id === activeTab);
      setActiveTab(TABS[(idx+1) % TABS.length]!.id);
      return;
    }
    if (input === 'r') { void d.refresh(); return; }
    if (input === '1') setActiveTab('overview');
    if (input === '2') setActiveTab('conflicts');
    if (input === '3') setActiveTab('who');
    if (input === '4') setActiveTab('before');
  }, { isActive: isTTY });

  const conflictCount = d.conflicts.length;
  const criticalCount = d.conflicts.filter(c => c.severity === 'critical' || c.severity === 'high').length;
  const ageStr = d.dataAge !== null ? fmtAge(d.dataAge) : null;
  const isStale = d.dataAge !== null && d.dataAge > 1800;

  return (
    <Box flexDirection="column" width="100%">
      {/* Header */}
      <Box borderStyle="single" borderColor="cyan" paddingX={1} justifyContent="space-between">
        <Box gap={2}>
          <Text bold color="cyan">DevSync</Text>
          <Text color="gray">{repo.split('/')[1] ?? repo}</Text>
          <Text color="gray">  </Text>
          {TABS.map(tab => {
            const isActive = activeTab === tab.id;
            const badge = tab.id === 'conflicts' && conflictCount > 0
              ? ` (${criticalCount > 0 ? '🔴' : '🟡'}${conflictCount})`
              : '';
            return (
              <Text key={tab.id} bold={isActive} color={isActive ? 'white' : 'gray'} backgroundColor={isActive ? 'blue' : undefined}>
                {' '}{tab.label}{badge}{' '}
              </Text>
            );
          })}
        </Box>
        <Box gap={2}>
          {d.loading && <Text color="yellow">syncing…</Text>}
          {d.error && <Text color="red">⚠ offline</Text>}
          {ageStr && !d.loading && (
            <Text color={isStale ? 'yellow' : 'gray'} dimColor={!isStale}>
              {isStale ? '⚠ ' : ''}{ageStr}
            </Text>
          )}
        </Box>
      </Box>

      {/* Content */}
      <Box flexDirection="column" paddingX={1} minHeight={22}>
        {d.error ? (
          <Box flexDirection="column" paddingY={1}>
            <Text color="red">Cannot connect to DevSync daemon.</Text>
            <Text color="gray">Start it with: <Text color="white">devsync daemon start</Text></Text>
          </Box>
        ) : activeTab === 'overview' ? (
          <Overview prs={d.prs} conflicts={d.conflicts} hotmap={d.hotmap} currentBranch={d.currentBranch} />
        ) : activeTab === 'conflicts' ? (
          <ConflictsTab conflicts={d.conflicts} currentBranch={d.currentBranch} />
        ) : activeTab === 'who' ? (
          <SearchPanel repo={repo} mode="who" isActive={activeTab === 'who'} />
        ) : (
          <SearchPanel repo={repo} mode="before" isActive={activeTab === 'before'} />
        )}
      </Box>

      {/* Footer */}
      <Box borderStyle="single" borderColor="gray" paddingX={1}>
        <Text color="gray">
          <Text color="white">1</Text> Overview{'  '}
          <Text color="white">2</Text> Conflicts{'  '}
          <Text color="white">3</Text> Who{'  '}
          <Text color="white">4</Text> Before{'  '}
          <Text color="white">Tab</Text> cycle{'  '}
          {(activeTab === 'who' || activeTab === 'before') && <><Text color="cyan">/</Text>{' '}search{'  '}</>}
          <Text color="white">r</Text> refresh{'  '}
          <Text color="white">q</Text> quit
        </Text>
      </Box>
    </Box>
  );
}
