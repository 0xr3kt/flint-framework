import React, { useState, useEffect, useCallback } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { useDaemon } from './hooks/useDaemon.js';
import { sendToDaemon } from '../mcp/daemon-client.js';
import { readDecisions } from '../decisions/reader.js';
import type { ConflictAlert, PullRequest } from '../types.js';
import type { HotZone, Decision, ActivityData, GitCommit, GitBranch, UserPresence } from './hooks/useDaemon.js';

type Tab = 'team' | 'conflicts' | 'hotzones' | 'decisions' | 'context' | 'activity' | 'before';

const TABS: { id: Tab; label: string; key: string }[] = [
  { id: 'team',      label: 'Team',    key: '1' },
  { id: 'conflicts', label: 'Conflicts', key: '2' },
  { id: 'hotzones',  label: 'HotZones', key: '3' },
  { id: 'decisions', label: 'Decide',  key: '4' },
  { id: 'context',   label: 'Context', key: '5' },
  { id: 'activity',  label: 'Activity', key: '6' },
  { id: 'before',    label: 'Before',  key: '7' },
];

interface AppProps { repo: string }

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function bar(count: number, max: number, width = 12): string {
  const filled = Math.max(1, Math.round((count / max) * width));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

const SEV: Record<string, { color: string; dot: string }> = {
  critical: { color: 'red',         dot: '●' },
  high:     { color: 'yellow',      dot: '●' },
  medium:   { color: 'yellowBright',dot: '●' },
  low:      { color: 'gray',        dot: '●' },
};

function parseFiles(raw: string | string[]): string[] {
  if (Array.isArray(raw)) return raw;
  try { return JSON.parse(raw) as string[]; } catch { return []; }
}

function fmtScore(score: number): string {
  if (score >= 0.8) return 'active';
  if (score >= 0.4) return 'slowing';
  return 'stale';
}

function scoreColor(score: number): string {
  if (score >= 0.8) return 'green';
  if (score >= 0.4) return 'yellow';
  return 'gray';
}

// ── Tab 1: Team ──────────────────────────────────────────────────────────────

function TeamTab({
  prs, conflicts, currentBranch,
}: {
  prs: PullRequest[];
  conflicts: ConflictAlert[];
  currentBranch: string | null;
}) {
  const myPr = prs.find(p => p.head_branch === currentBranch);
  const conflictedBranches = new Set(conflicts.flatMap(c => [c.branch_a, c.branch_b]));
  const activePrs = prs.filter(p => !p.is_stale);
  const stalePrs = prs.filter(p => !!p.is_stale);
  const myConflicts = currentBranch
    ? conflicts.filter(c => c.branch_a === currentBranch || c.branch_b === currentBranch)
    : [];

  return (
    <Box flexDirection="column" paddingY={1}>
      {/* Your branch */}
      {currentBranch && currentBranch !== 'HEAD' && (
        <Box flexDirection="column" marginBottom={1}>
          <Box gap={2}>
            <Text bold color="cyan">YOU</Text>
            <Text bold>{currentBranch}</Text>
            {myPr ? <Text color="gray">PR #{myPr.pr_number}</Text> : <Text color="gray" dimColor>no PR yet</Text>}
          </Box>
          <Box paddingLeft={4}>
            {myConflicts.length === 0
              ? <Text color="green">✓ No conflicts</Text>
              : myConflicts.map(c => {
                  const opp = c.branch_a === currentBranch ? c.author_b : c.author_a;
                  return (
                    <Text key={c.id} color={SEV[c.severity]?.color ?? 'yellow'}>
                      ⚠ {c.severity} conflict with @{opp}
                    </Text>
                  );
                })
            }
          </Box>
        </Box>
      )}

      {/* Active PRs */}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Active PRs ({activePrs.length})</Text>
        {activePrs.length === 0 && <Box paddingLeft={2}><Text color="gray" dimColor>No active PRs</Text></Box>}
        {activePrs.map(pr => {
          const hasConflict = conflictedBranches.has(pr.head_branch);
          const age = pr.last_commit_at ? fmtAge(Math.floor(Date.now()/1000) - pr.last_commit_at) : '?';
          const branch = pr.head_branch.length > 30 ? pr.head_branch.slice(0,28)+'…' : pr.head_branch;
          return (
            <Box key={pr.pr_number} gap={1} paddingLeft={1}>
              <Text color={hasConflict ? 'red' : 'green'}>{hasConflict ? '⚠' : '·'}</Text>
              <Text color="gray">#{String(pr.pr_number).padEnd(5)}</Text>
              <Text bold color="cyan">@{pr.author_login.padEnd(14)}</Text>
              <Text color={scoreColor(pr.activity_score)}>{fmtScore(pr.activity_score).padEnd(8)}</Text>
              <Text>{branch.padEnd(32)}</Text>
              <Text color="gray" dimColor>{age}</Text>
            </Box>
          );
        })}
      </Box>

      {/* Stale PRs */}
      {stalePrs.length > 0 && (
        <Box flexDirection="column">
          <Text color="gray">Stale ({stalePrs.length})</Text>
          {stalePrs.slice(0, 5).map(pr => {
            const age = pr.last_commit_at ? fmtAge(Math.floor(Date.now()/1000) - pr.last_commit_at) : '?';
            return (
              <Box key={pr.pr_number} gap={1} paddingLeft={1}>
                <Text color="gray" dimColor>·  #{String(pr.pr_number).padEnd(5)} @{pr.author_login.padEnd(14)} {pr.head_branch.slice(0,28).padEnd(32)} {age}</Text>
              </Box>
            );
          })}
          {stalePrs.length > 5 && <Box paddingLeft={2}><Text color="gray" dimColor>…+{stalePrs.length-5} more</Text></Box>}
        </Box>
      )}
    </Box>
  );
}

// ── Tab 2: Conflicts ─────────────────────────────────────────────────────────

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
      <Text bold>{conflicts.length} conflict{conflicts.length!==1?'s':''} detected</Text>
      <Text> </Text>
      {sorted.map(c => {
        const isMine = c.branch_a === currentBranch || c.branch_b === currentBranch;
        const files = parseFiles(c.shared_files as unknown as string);
        return (
          <Box key={c.id} flexDirection="column" marginBottom={1}>
            <Box gap={2}>
              <Text bold color={SEV[c.severity]?.color}>[{c.severity.toUpperCase()}]</Text>
              {isMine && <Text bold color="cyan">[YOURS]</Text>}
              <Text bold>@{c.author_a}</Text><Text color="gray">↔</Text>
              <Text bold>@{c.author_b}</Text>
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

// ── Tab 3: Hot Zones ─────────────────────────────────────────────────────────

function HotZonesTab({ hotmap }: { hotmap: HotZone[] }) {
  if (hotmap.length === 0) {
    return (
      <Box paddingY={2}>
        <Text color="gray" dimColor>No directory activity data. Waiting for GitHub sync...</Text>
      </Box>
    );
  }

  const maxCount = Math.max(...hotmap.map(z => z.pr_count), 1);

  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold>Directory Activity Heatmap</Text>
      <Text color="gray" dimColor>Directories ranked by number of PRs touching them</Text>
      <Text> </Text>
      {hotmap.map(z => (
        <Box key={z.dir} gap={2} paddingLeft={1}>
          <Text>{z.dir.padEnd(28)}</Text>
          <Text color={z.conflict_severity ? (SEV[z.conflict_severity]?.color ?? 'green') : 'green'}>
            {bar(z.pr_count, maxCount)}
          </Text>
          <Text color="gray">{String(z.pr_count).padStart(2)} PR{z.pr_count !== 1 ? 's' : ' '}</Text>
          {z.conflict_severity && (
            <Text bold color={SEV[z.conflict_severity]?.color}>{z.conflict_severity}</Text>
          )}
        </Box>
      ))}
    </Box>
  );
}

// ── Tab 4: Decisions ─────────────────────────────────────────────────────────

function DecisionsTab({ decisions }: { decisions: Decision[] }) {
  // Also read local file-based decisions
  let localDecisions: Decision[] = [];
  try {
    const raw = readDecisions(process.cwd(), { limit: 50 });
    localDecisions = raw.map(d => ({
      id: d.id,
      type: d.type,
      title: d.title,
      body: d.body,
      author: d.author,
      timestamp: d.timestamp,
      status: d.status,
    }));
  } catch { /* no local decisions */ }

  // Merge: daemon-harvested + local file decisions, dedupe by id
  const seen = new Set<string>();
  const all: Decision[] = [];
  for (const d of [...decisions, ...localDecisions]) {
    if (!seen.has(d.id)) {
      seen.add(d.id);
      all.push(d);
    }
  }

  if (all.length === 0) {
    return (
      <Box paddingY={2} flexDirection="column">
        <Text color="gray" dimColor>No team decisions recorded yet.</Text>
        <Text color="gray" dimColor>Log one with: devsync log "Use Zod for validation"</Text>
      </Box>
    );
  }

  // Group by type
  const byType = new Map<string, Decision[]>();
  for (const d of all) {
    if (!byType.has(d.type)) byType.set(d.type, []);
    byType.get(d.type)!.push(d);
  }

  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold>{all.length} decision{all.length !== 1 ? 's' : ''}</Text>
      <Text> </Text>
      {all.map((d, i) => {
        const age = d.timestamp
          ? fmtAge(Math.floor((Date.now() - new Date(d.timestamp).getTime()) / 1000))
          : '';
        return (
          <Box key={`decision-${i}`} paddingLeft={2} gap={2}>
            <Text color="cyan">[{d.type}]</Text>
            <Text color="white">{d.title}</Text>
            <Text color="gray" dimColor>@{d.author}  {age}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

// ── Tab 5: Context ───────────────────────────────────────────────────────────

type ContextTierKey = 'micro' | 'standard' | 'full';
const CONTEXT_TIERS: { id: ContextTierKey; label: string; key: string; tokens: string }[] = [
  { id: 'micro',    label: 'Micro',    key: 'm', tokens: '~200' },
  { id: 'standard', label: 'Standard', key: 's', tokens: '~1500' },
  { id: 'full',     label: 'Full',     key: 'f', tokens: '~8000' },
];

function ContextTab({ repo, isActive }: { repo: string; isActive: boolean }) {
  const [tier, setTier] = useState<ContextTierKey>('standard');
  const [content, setContent] = useState<string | null>(null);
  const [age, setAge] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchTier = useCallback(async (t: ContextTierKey) => {
    setLoading(true);
    try {
      const res = await sendToDaemon<{ content: string; data_age_seconds: number }>('get_context', { repo, tier: t });
      setContent(res.content);
      setAge(res.data_age_seconds);
    } catch {
      setContent(null);
    }
    setLoading(false);
  }, [repo]);

  useEffect(() => { void fetchTier(tier); }, [tier, fetchTier]);

  useInput((input, key) => {
    if (!isActive) return;
    if (input === 'm') setTier('micro');
    if (input === 's') setTier('standard');
    if (input === 'f') setTier('full');
    if (key.leftArrow) {
      const idx = CONTEXT_TIERS.findIndex(t => t.id === tier);
      if (idx > 0) setTier(CONTEXT_TIERS[idx - 1]!.id);
    }
    if (key.rightArrow) {
      const idx = CONTEXT_TIERS.findIndex(t => t.id === tier);
      if (idx < CONTEXT_TIERS.length - 1) setTier(CONTEXT_TIERS[idx + 1]!.id);
    }
  }, { isActive });

  if (!content && !loading) {
    return (
      <Box paddingY={2} flexDirection="column">
        <Text color="gray" dimColor>No context generated yet. Waiting for first sync...</Text>
        <Text color="gray" dimColor>Context is auto-generated from team activity.</Text>
      </Box>
    );
  }

  const lines = (content ?? '').split('\n');
  const tierInfo = CONTEXT_TIERS.find(t => t.id === tier)!;

  return (
    <Box flexDirection="column" paddingY={1}>
      {/* Tier selector */}
      <Box gap={1} marginBottom={1}>
        {CONTEXT_TIERS.map(t => (
          <Text key={t.id} bold={t.id === tier} color={t.id === tier ? 'cyan' : 'gray'} inverse={t.id === tier}>
            {` ${t.key.toUpperCase()}:${t.label} (${t.tokens}) `}
          </Text>
        ))}
        {loading && <Text color="yellow">loading...</Text>}
        {!loading && age !== null && <Text color="gray" dimColor>({fmtAge(age)})</Text>}
      </Box>

      {/* Render context markdown */}
      {lines.map((line, i) => {
        if (line.startsWith('<!-- ')) return <Text key={i} color="gray" dimColor>{line}</Text>;
        if (line.startsWith('# ')) return <Text key={i} bold color="cyan">{line.slice(2)}</Text>;
        if (line.startsWith('## ')) return <Text key={i} bold color="white">{line.slice(3)}</Text>;
        if (line.startsWith('| ') && line.includes('---')) return <Text key={i} color="gray" dimColor>{line}</Text>;
        if (line.startsWith('| ')) return <Text key={i} color="white">{line}</Text>;
        if (line.startsWith('- ')) {
          // Color-code alert types
          if (line.includes('CRITICAL')) return <Box key={i} paddingLeft={2}><Text color="red" bold>· {line.slice(2)}</Text></Box>;
          if (line.includes('HIGH')) return <Box key={i} paddingLeft={2}><Text color="red">· {line.slice(2)}</Text></Box>;
          if (line.includes('CONFLICT')) return <Box key={i} paddingLeft={2}><Text color="red">· {line.slice(2)}</Text></Box>;
          if (line.includes('HOT')) return <Box key={i} paddingLeft={2}><Text color="yellow">· {line.slice(2)}</Text></Box>;
          if (line.includes('DECISION')) return <Box key={i} paddingLeft={2}><Text color="blue">· {line.slice(2)}</Text></Box>;
          if (line.includes('RECENT')) return <Box key={i} paddingLeft={2}><Text color="green">· {line.slice(2)}</Text></Box>;
          if (line.includes('BRANCH')) return <Box key={i} paddingLeft={2}><Text color="magenta">· {line.slice(2)}</Text></Box>;
          return <Box key={i} paddingLeft={2}><Text color="white">· {line.slice(2)}</Text></Box>;
        }
        if (line === 'INFERENCE') return <Text key={i} bold color="yellow">INFERENCE</Text>;
        if (line.startsWith('ALERTS')) return <Text key={i} bold color="white">ALERTS</Text>;
        if (line.trim() === '') return <Text key={i}> </Text>;
        return <Text key={i} color="gray">{line}</Text>;
      })}

      {/* Hint */}
      <Box marginTop={1}>
        <Text color="gray" dimColor>
          <Text color="white">m</Text>/
          <Text color="white">s</Text>/
          <Text color="white">f</Text>{' switch tier  '}
          <Text color="white">←</Text>/
          <Text color="white">→</Text>{' prev/next'}
        </Text>
      </Box>
    </Box>
  );
}

// ── Tab 6: Activity ──────────────────────────────────────────────────────────

function ActivityTab({ activity, presence, conflicts }: { activity: ActivityData | null; presence: UserPresence[]; conflicts: ConflictAlert[] }) {
  if (!activity) {
    return (
      <Box paddingY={2}>
        <Text color="gray" dimColor>Loading git activity...</Text>
      </Box>
    );
  }

  // Calculate risk per user: check if their branch/files overlap with anyone else
  function getUserRisk(user: UserPresence): { level: string; color: string; reason: string } {
    // Check if user's branch has a conflict
    const userConflicts = conflicts.filter(c =>
      c.branch_a === user.branch || c.branch_b === user.branch ||
      c.author_a === user.user || c.author_b === user.user
    );
    if (userConflicts.some(c => c.severity === 'critical' || c.severity === 'high')) {
      return { level: 'HIGH', color: 'red', reason: 'active conflict' };
    }
    if (userConflicts.length > 0) {
      return { level: 'MED', color: 'yellow', reason: 'file overlap' };
    }
    // Check if modified files overlap with other presence members
    if (user.modified_files.length > 0) {
      for (const other of presence) {
        if (other.user === user.user) continue;
        const overlap = user.modified_files.filter(f => other.modified_files.includes(f));
        if (overlap.length > 0) {
          return { level: 'MED', color: 'yellow', reason: `editing same files as @${other.user}` };
        }
      }
    }
    if (!user.last_commit?.pushed) {
      return { level: 'LOW', color: 'cyan', reason: 'unpushed commit' };
    }
    return { level: '—', color: 'green', reason: '' };
  }

  const { commits, branches, stats } = activity;
  const maxDirCommits = Math.max(...stats.most_active_dirs.map(d => d.commit_count), 1);

  // Group commits by day
  const groups = new Map<string, GitCommit[]>();
  for (const c of commits.slice(0, 30)) {
    const date = new Date(c.timestamp * 1000);
    const now = new Date();
    const diffDays = Math.floor((now.getTime() - date.getTime()) / 86400000);
    let label = 'Older';
    if (diffDays === 0) label = 'Today';
    else if (diffDays === 1) label = 'Yesterday';
    else if (diffDays < 7) label = 'This Week';
    else if (diffDays < 30) label = 'This Month';
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(c);
  }

  return (
    <Box flexDirection="column" paddingY={1}>
      {/* Stats */}
      <Box gap={4} marginBottom={1}>
        <Box flexDirection="column">
          <Text color="gray" dimColor>Commits (30d)</Text>
          <Text bold>{stats.total_commits_30d}</Text>
        </Box>
        <Box flexDirection="column">
          <Text color="gray" dimColor>Contributors</Text>
          <Text bold>{stats.contributors_30d.length}</Text>
        </Box>
        <Box flexDirection="column">
          <Text color="gray" dimColor>Branches</Text>
          <Text bold>{branches.length}</Text>
        </Box>
      </Box>

      {/* Live Team Presence */}
      {presence.length > 0 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold>Live Team Status</Text>
          {presence.map(p => {
            const risk = getUserRisk(p);
            const age = p.last_commit ? fmtAge(Math.floor(Date.now() / 1000) - p.last_commit.at) : '';
            const pushStatus = p.last_commit && !p.last_commit.pushed
              ? ' PUSH PENDING'
              : '';
            return (
              <Box key={p.user} gap={1} paddingLeft={1}>
                <Text color={p.online ? 'green' : 'gray'}>{p.online ? '●' : '○'}</Text>
                <Text bold color="cyan">@{p.user.padEnd(14)}</Text>
                <Text>{p.branch.padEnd(28)}</Text>
                {pushStatus && <Text bold color="yellow">{pushStatus}</Text>}
                {!pushStatus && age && <Text color="gray">{age}</Text>}
                {risk.level !== '—' && (
                  <Text bold color={risk.color}> [{risk.level}] {risk.reason}</Text>
                )}
              </Box>
            );
          })}
          {presence.some(p => p.modified_files.length > 0) && (
            <Box flexDirection="column" paddingLeft={3} marginTop={1}>
              <Text color="gray" dimColor>Active edits:</Text>
              {presence.filter(p => p.modified_files.length > 0).map(p => (
                <Box key={p.user} paddingLeft={1} gap={1}>
                  <Text color="gray">@{p.user}:</Text>
                  <Text color="gray" dimColor>{p.modified_files.slice(0, 3).join(', ')}{p.modified_files.length > 3 ? ` +${p.modified_files.length - 3}` : ''}</Text>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )}

      {/* Branches */}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Branches ({branches.length})</Text>
        {branches.slice(0, 8).map(b => (
          <Box key={b.name} gap={1} paddingLeft={1}>
            <Text color={b.is_current ? 'green' : 'gray'}>{b.is_current ? '●' : '·'}</Text>
            <Text color={b.is_current ? 'green' : 'white'}>{b.name.padEnd(28)}</Text>
            {b.ahead > 0 && <Text color="cyan">{b.ahead} ahead</Text>}
            {b.behind > 0 && <Text color="yellow">{b.behind} behind</Text>}
            {b.ahead === 0 && b.behind === 0 && !b.is_current && <Text color="gray" dimColor>up to date</Text>}
          </Box>
        ))}
      </Box>

      {/* Active directories */}
      {stats.most_active_dirs.length > 0 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold>Most Active Dirs (30d)</Text>
          {stats.most_active_dirs.slice(0, 6).map(d => (
            <Box key={d.dir} gap={2} paddingLeft={1}>
              <Text>{d.dir.padEnd(24)}</Text>
              <Text color="cyan">{bar(d.commit_count, maxDirCommits, 10)}</Text>
              <Text color="gray">{d.commit_count} commits</Text>
            </Box>
          ))}
        </Box>
      )}

      {/* Commit timeline */}
      <Box flexDirection="column">
        <Text bold>Recent Commits</Text>
        {[...groups.entries()].map(([label, cs]) => (
          <Box key={label} flexDirection="column" marginBottom={1}>
            <Text color="gray" dimColor>── {label} ──</Text>
            {cs.slice(0, 6).map(c => {
              const age = fmtAge(Math.floor(Date.now() / 1000) - c.timestamp);
              const msg = c.message.length > 50 ? c.message.slice(0, 48) + '…' : c.message;
              return (
                <Box key={c.hash} gap={1} paddingLeft={1}>
                  <Text color="gray">{c.short_hash}</Text>
                  <Text color="cyan">@{c.author_name.padEnd(12)}</Text>
                  <Text>{msg.padEnd(52)}</Text>
                  <Text color="gray" dimColor>{age}</Text>
                </Box>
              );
            })}
            {cs.length > 6 && <Box paddingLeft={2}><Text color="gray" dimColor>…+{cs.length - 6} more</Text></Box>}
          </Box>
        ))}
      </Box>
    </Box>
  );
}

// ── Tab 7: Before (Search) ───────────────────────────────────────────────────

interface SearchEntry { branch:string; pr_number:number; author_login:string; additions:number; deletions:number; updated_at:number }
interface SearchOther { branch:string; pr_number:number; author_login:string; updated_at:number; is_stale:number }
interface SearchResult {
  path: string;
  entries: SearchEntry[];
  conflicts: ConflictAlert[];
  decisions: Array<{ title:string; author:string; ageSeconds:number }>;
  others: SearchOther[];
}

function BeforeTab({ repo, isActive }: { repo: string; isActive: boolean }) {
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

      const whoPathRes = await sendToDaemon<{ entries: SearchOther[] }>('who_is_on_paths', { repo, paths: [trimmed] });
      const seen = new Set<string>();
      const others = whoPathRes.entries.filter((e: SearchOther) => {
        if (e.is_stale !== 0 || seen.has(e.branch)) return false;
        seen.add(e.branch);
        return true;
      });

      const decisions = readDecisions(process.cwd(), { limit: 20 })
        .filter(d => d.context?.files?.some((f: string) => f.startsWith(trimmed) || trimmed.startsWith(f)))
        .slice(0,3)
        .map(d => ({ title: d.title, author: d.author, ageSeconds: Math.floor((Date.now()-new Date(d.timestamp).getTime())/1000) }));

      setResult({ path: trimmed, entries: whoRes.entries, conflicts: fileConflicts, decisions, others });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [repo]);

  useInput((input, key) => {
    if (input === '/') { setInputActive(true); setQuery(''); return; }
    if (key.escape) { setResult(null); setError(null); }
  }, { isActive: isActive && !inputActive });

  useInput((_i, key) => {
    if (key.escape) { setInputActive(false); setQuery(''); }
  }, { isActive: isActive && inputActive });

  return (
    <Box flexDirection="column" paddingY={1}>
      {loading && <Text color="yellow">Searching…</Text>}
      {error && <Text color="red">⚠ {error}</Text>}

      {result && !loading && (
        <Box flexDirection="column">
          <Box gap={2} marginBottom={1}>
            <Text bold>{result.path}</Text>
            {result.conflicts.length > 0
              ? <Text bold color="red">⚠ {result.conflicts.length} conflict{result.conflicts.length!==1?'s':''}</Text>
              : result.entries.length === 0
                ? <Text color="green">✓ nobody else here</Text>
                : null
            }
          </Box>

          {result.entries.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Text color="gray" dimColor>Open PRs ({result.entries.length})</Text>
              {result.entries.map(e => (
                <Box key={e.pr_number} gap={2} paddingLeft={1}>
                  <Text bold color="cyan">@{e.author_login}</Text>
                  <Text color="gray">PR #{e.pr_number}</Text>
                  <Text>{e.branch}</Text>
                  <Text color="gray" dimColor>+{e.additions}/-{e.deletions}  {fmtAge(Math.floor(Date.now()/1000)-e.updated_at)}</Text>
                </Box>
              ))}
            </Box>
          )}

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
          <Text color="gray">Pre-flight check before editing a file</Text>
          <Text color="gray" dimColor>Press / to search a file path</Text>
        </Box>
      )}

      <Box marginTop={1} gap={1}>
        {inputActive ? (
          <>
            <Text color="cyan">/</Text>
            <TextInput value={query} onChange={setQuery} onSubmit={val => { void run(val); }} placeholder="src/auth/session.ts" focus={true} />
            <Text color="gray" dimColor>↵ search  Esc cancel</Text>
          </>
        ) : (
          <Text color="gray" dimColor>{result ? '/ new search  · Esc clear' : 'Press / to search'}</Text>
        )}
      </Box>
    </Box>
  );
}

// ── Main App ─────────────────────────────────────────────────────────────────

export function App({ repo }: AppProps) {
  const { exit } = useApp();
  const [activeTab, setActiveTab] = useState<Tab>('team');
  const d = useDaemon(repo);
  const isTTY = process.stdin.isTTY === true;

  useInput((input, key) => {
    if ((key.ctrl && input === 'c') || input === 'q') { exit(); return; }
    if (key.tab) {
      const idx = TABS.findIndex(t => t.id === activeTab);
      setActiveTab(TABS[(idx+1) % TABS.length]!.id);
      return;
    }
    if (input === 'r') { void d.refresh(); return; }
    if (input === '1') setActiveTab('team');
    if (input === '2') setActiveTab('conflicts');
    if (input === '3') setActiveTab('hotzones');
    if (input === '4') setActiveTab('decisions');
    if (input === '5') setActiveTab('context');
    if (input === '6') setActiveTab('activity');
    if (input === '7') setActiveTab('before');
  }, { isActive: isTTY });

  const conflictCount = d.conflicts.length;
  const criticalCount = d.conflicts.filter(c => c.severity === 'critical' || c.severity === 'high').length;
  const ageStr = d.dataAge !== null ? fmtAge(d.dataAge) : null;
  const isStale = d.dataAge !== null && d.dataAge > 1800;

  return (
    <Box flexDirection="column" width="100%">
      {/* Header */}
      <Box paddingX={1} marginBottom={0}>
        <Text bold color="cyan">⚡ DevSync</Text>
        <Text color="gray"> {repo.split('/')[1] ?? repo}  </Text>
        {d.loading && <Text color="yellow">syncing…</Text>}
        {!d.loading && d.error && <Text color="red">⚠ offline</Text>}
        {!d.loading && !d.error && ageStr && (
          <Text color={isStale ? 'yellow' : 'gray'} dimColor={!isStale}>{ageStr}</Text>
        )}
      </Box>
      <Box paddingX={1} marginBottom={0}>
        {TABS.map(tab => {
          const isActive = activeTab === tab.id;
          const badge = tab.id === 'conflicts' && conflictCount > 0 ? `(${conflictCount})` : '';
          return (
            <React.Fragment key={tab.id}>
              <Text bold={isActive} color={isActive ? 'cyan' : 'gray'} inverse={isActive}>
                {` ${tab.key}:${tab.label}${badge} `}
              </Text>
              <Text> </Text>
            </React.Fragment>
          );
        })}
      </Box>
      <Box paddingX={1}><Text color="gray">{'─'.repeat(76)}</Text></Box>

      {/* Content */}
      <Box flexDirection="column" paddingX={1} minHeight={20}>
        {d.error ? (
          <Box flexDirection="column" paddingY={1}>
            <Text color="red">Cannot connect to DevSync daemon.</Text>
            <Text color="gray">Start it with: <Text color="white">devsync start</Text></Text>
          </Box>
        ) : activeTab === 'team' ? (
          <TeamTab prs={d.prs} conflicts={d.conflicts} currentBranch={d.currentBranch} />
        ) : activeTab === 'conflicts' ? (
          <ConflictsTab conflicts={d.conflicts} currentBranch={d.currentBranch} />
        ) : activeTab === 'hotzones' ? (
          <HotZonesTab hotmap={d.hotmap} />
        ) : activeTab === 'decisions' ? (
          <DecisionsTab decisions={d.decisions} />
        ) : activeTab === 'context' ? (
          <ContextTab repo={repo} isActive={activeTab === 'context'} />
        ) : activeTab === 'activity' ? (
          <ActivityTab activity={d.activity} presence={d.presence} conflicts={d.conflicts} />
        ) : (
          <BeforeTab repo={repo} isActive={activeTab === 'before'} />
        )}
      </Box>

      {/* Footer */}
      <Box paddingX={1}>
        <Text color="gray">
          <Text color="white">1-7</Text>{' switch  '}
          <Text color="white">Tab</Text>{' cycle  '}
          {activeTab === 'before' && <><Text color="cyan">/</Text>{' search  '}</>}
          <Text color="white">r</Text>{' refresh  '}
          <Text color="white">q</Text>{' quit'}
        </Text>
      </Box>
    </Box>
  );
}
