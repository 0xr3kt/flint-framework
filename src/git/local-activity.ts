import { execSync } from 'node:child_process';

export interface GitCommit {
  hash: string;
  short_hash: string;
  author_name: string;
  author_email: string;
  timestamp: number;
  message: string;
  branch: string;
  files: Array<{ path: string; status: 'A' | 'M' | 'D' | 'R' }>;
}

export interface GitBranch {
  name: string;
  head_sha: string;
  last_commit_at: number;
  author: string;
  is_current: boolean;
  ahead: number;
  behind: number;
}

function git(cmd: string, cwd: string): string {
  try {
    return execSync(`git ${cmd}`, {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
    }).trim();
  } catch {
    return '';
  }
}

export function parseGitLog(repoPath: string, days = 30, maxCommits = 200): GitCommit[] {
  // Get commits with files in one pass
  const raw = git(
    `log --all --since="${days} days ago" --max-count=${maxCommits} --format="COMMIT_START%n%H%n%h%n%an%n%ae%n%at%n%s%n%D" --name-status`,
    repoPath,
  );

  if (!raw) return [];

  const commits: GitCommit[] = [];
  const blocks = raw.split('COMMIT_START\n').filter(b => b.trim());

  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.length < 6) continue;

    const hash = lines[0]!;
    const short_hash = lines[1]!;
    const author_name = lines[2]!;
    const author_email = lines[3]!;
    const timestamp = parseInt(lines[4]!, 10);
    const message = lines[5]!;
    const refs = lines[6] ?? '';

    // Extract branch from refs (e.g. "HEAD -> main, origin/main")
    let branch = 'unknown';
    if (refs) {
      const match = refs.match(/(?:HEAD -> |origin\/)([^,\s)]+)/);
      if (match) branch = match[1]!;
    }

    // Parse file statuses (lines after refs, format: "M\tpath" or "A\tpath")
    const files: GitCommit['files'] = [];
    for (let i = 7; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line || line.length < 3) continue;
      const tab = line.indexOf('\t');
      if (tab === -1) continue;
      const status = line[0] as 'A' | 'M' | 'D' | 'R';
      const path = line.slice(tab + 1).split('\t').pop()!; // handle renames: R100\told\tnew
      if (path && ['A', 'M', 'D', 'R'].includes(status)) {
        files.push({ path, status });
      }
    }

    commits.push({ hash, short_hash, author_name, author_email, timestamp, message, branch, files });
  }

  return commits;
}

export function parseGitBranches(repoPath: string): GitBranch[] {
  const currentBranch = git('rev-parse --abbrev-ref HEAD', repoPath);
  const baseBranch = detectBaseBranch(repoPath);

  const raw = git(
    'branch -a --format="%(refname:short)|%(objectname:short)|%(committerdate:unix)|%(authorname)"',
    repoPath,
  );

  if (!raw) return [];

  const seen = new Set<string>();
  const branches: GitBranch[] = [];

  for (const line of raw.split('\n')) {
    const parts = line.split('|');
    if (parts.length < 4) continue;

    let name = parts[0]!;
    // Skip remote tracking refs, keep only clean names
    if (name.startsWith('origin/')) name = name.slice(7);
    if (name === 'HEAD') continue;
    if (seen.has(name)) continue;
    seen.add(name);

    const head_sha = parts[1]!;
    const last_commit_at = parseInt(parts[2]!, 10);
    const author = parts[3]!;
    const is_current = name === currentBranch;

    // Compute ahead/behind vs base branch
    let ahead = 0;
    let behind = 0;
    if (name !== baseBranch) {
      const ab = git(`rev-list --left-right --count ${baseBranch}...${name}`, repoPath);
      if (ab) {
        const [b, a] = ab.split('\t').map(Number);
        ahead = a ?? 0;
        behind = b ?? 0;
      }
    }

    branches.push({ name, head_sha, last_commit_at, author, is_current, ahead, behind });
  }

  // Sort: current first, then by last commit descending
  branches.sort((a, b) => {
    if (a.is_current) return -1;
    if (b.is_current) return 1;
    return b.last_commit_at - a.last_commit_at;
  });

  return branches;
}

function detectBaseBranch(repoPath: string): string {
  // Check common base branches
  for (const candidate of ['main', 'master', 'develop']) {
    const exists = git(`rev-parse --verify ${candidate}`, repoPath);
    if (exists) return candidate;
  }
  return 'main';
}

export function getCurrentBranch(repoPath: string): string {
  return git('rev-parse --abbrev-ref HEAD', repoPath) || 'main';
}

export function getRepoStats(repoPath: string, days = 30): {
  total_commits_30d: number;
  contributors_30d: string[];
  most_active_dirs: Array<{ dir: string; commit_count: number }>;
} {
  const commits = parseGitLog(repoPath, days);

  const contributors = new Set<string>();
  const dirCounts = new Map<string, number>();

  for (const c of commits) {
    contributors.add(c.author_name);
    for (const f of c.files) {
      const parts = f.path.split('/');
      const dir = parts.length > 1 ? parts.slice(0, 2).join('/') : parts[0]!;
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
    }
  }

  const most_active_dirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([dir, commit_count]) => ({ dir, commit_count }));

  return {
    total_commits_30d: commits.length,
    contributors_30d: [...contributors],
    most_active_dirs,
  };
}
