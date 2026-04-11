import { writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';

export type DecisionType = 'architecture' | 'rejected-approach' | 'constraint' | 'process' | 'dependency';
export type DecisionStatus = 'proposed' | 'accepted' | 'rejected';

export interface DecisionInput {
  author: string;           // GitHub username
  type: DecisionType;
  title: string;            // max 100 chars
  body: string;             // max 2000 chars
  context?: {
    pr_number?: number;
    branch?: string;
    files?: string[];
  };
  status?: DecisionStatus;
  supersedes?: string[];    // IDs of decisions this replaces
  expires_at?: string | null; // ISO 8601
  private?: boolean;
}

export interface DecisionRecord extends Required<Omit<DecisionInput, 'context'>> {
  schema_version: 1;
  id: string;
  timestamp: string;
  context?: DecisionInput['context'];
}

/**
 * Validates and writes a decision to .devsync/decisions/{timestamp}_{author}_{id}.json
 * Returns the written file path.
 */
export function writeDecision(input: DecisionInput, repoRoot = process.cwd()): string {
  // Validate
  if (!input.title || input.title.length === 0) throw new Error('title is required');
  if (input.title.length > 100) throw new Error('title must be ≤ 100 characters');
  if (!input.body || input.body.length === 0) throw new Error('body is required');
  if (input.body.length > 2000) throw new Error('body must be ≤ 2000 characters');
  if (!input.author) throw new Error('author is required');

  const validTypes: DecisionType[] = ['architecture', 'rejected-approach', 'constraint', 'process', 'dependency'];
  if (!validTypes.includes(input.type)) {
    throw new Error(`type must be one of: ${validTypes.join(', ')}`);
  }

  const id = nanoid(8);
  const timestamp = new Date().toISOString();
  const tsMs = Date.now();

  const record: DecisionRecord = {
    schema_version: 1,
    id,
    timestamp,
    author: input.author,
    type: input.type,
    title: input.title.trim(),
    body: input.body.trim(),
    status: input.status ?? 'proposed',
    supersedes: input.supersedes ?? [],
    expires_at: input.expires_at ?? null,
    private: input.private ?? false,
  };

  if (input.context) {
    record.context = input.context;
  }

  // Determine storage location
  // private decisions go to ~/.devsync/private-decisions/
  // public decisions go to .devsync/decisions/ in the repo
  let decisionsDir: string;
  if (record.private) {
    decisionsDir = join(homedir(), '.devsync', 'private-decisions');
  } else {
    decisionsDir = join(repoRoot, '.devsync', 'decisions');
  }

  mkdirSync(decisionsDir, { recursive: true });

  // Filename: {unix_ms}_{author}_{id}.json — unique across all developers
  const safeAuthor = input.author.replace(/[^a-zA-Z0-9-]/g, '_');
  const filename = `${tsMs}_${safeAuthor}_${id}.json`;
  const filePath = join(decisionsDir, filename);

  writeFileSync(filePath, JSON.stringify(record, null, 2) + '\n', 'utf-8');

  return filePath;
}
