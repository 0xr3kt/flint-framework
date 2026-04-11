/**
 * Seeds DevSync with a realistic 5-developer warzone scenario.
 *
 * THE SCENE:
 *   Monday morning. 5 devs on a SaaS platform — auth refactor, payment integration,
 *   schema migration, user management, and a rate limiter fix are all landing THIS WEEK.
 *   Multiple collisions detected. One PR is approved and about to merge into code
 *   that two other people are actively rewriting.
 *
 * THE CAST:
 *   lostboi  — senior, owns auth + API. Fixing rate limiter bug.
 *   alice    — OAuth2 migration. Big PR, approved, CI green. About to merge.
 *   bob      — Stripe billing integration. Touching shared models + config.
 *   charlie  — DB schema migration + pool tuning. Overlaps with bob on payments.
 *   diana    — New user management endpoints. Her auth changes collide with alice.
 *
 * CONFLICTS:
 *   CRITICAL: alice (#42) ↔ diana (#91) on auth/handler.ts + api/routes.ts
 *   HIGH:     charlie (#87) ↔ bob (#93) on migrations + payment model + config + package.json
 *   MEDIUM:   alice (#42) ↔ bob (#93) on package.json + config/app.ts
 *   LOW:      alice (#42) ↔ charlie (#87) on package.json (only 1 shared file)
 *
 * Run: node scripts/seed-mock.mjs
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_PATH = join(homedir(), '.devsync', 'cache.db');
const REPO = process.env.DEVSYNC_SEED_REPO || 'acme-corp/platform';
const now = Math.floor(Date.now() / 1000);
const h = (n) => now - n * 3600;
const d = (n) => now - n * 86400;

// ── Bootstrap DB ─────────────────────────────────────────────────────────────
const schemaSql = readFileSync(join(__dirname, '..', 'dist', 'src', 'db', 'schema.sql'), 'utf-8');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

const stmts = schemaSql
  .split(';')
  .map(s => s.split('\n').filter(l => !l.trimStart().startsWith('--')).join('\n').trim())
  .filter(s => s.length > 0 && !s.toUpperCase().startsWith('PRAGMA'));
for (const stmt of stmts) { db.exec(stmt + ';'); }

const colMigrations = [
  'ALTER TABLE file_touch_index ADD COLUMN line_ranges TEXT DEFAULT NULL',
  'ALTER TABLE pull_requests ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE pull_requests ADD COLUMN review_decision TEXT DEFAULT NULL',
  'ALTER TABLE pull_requests ADD COLUMN ci_status TEXT DEFAULT NULL',
  'ALTER TABLE pull_requests ADD COLUMN approvals_count INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE conflict_alerts ADD COLUMN reasons TEXT DEFAULT '[]'",
];
for (const sql of colMigrations) { try { db.exec(sql); } catch { /* already exists */ } }

// ── Clear ────────────────────────────────────────────────────────────────────
for (const tbl of ['pull_requests', 'file_touch_index', 'conflict_alerts', 'context_cache', 'team_state', 'file_history', 'harvested_decisions', 'user_checkpoints', 'pr_file_patches', 'pr_review_comments']) {
  db.exec(`DELETE FROM ${tbl} WHERE repo = '${REPO}'`);
}

// ═══════════════════════════════════════════════════════════════════════════
// PULL REQUESTS
// ═══════════════════════════════════════════════════════════════════════════

const prs = [
  //                                                                                                  draft  review              ci        approvals
  { pr: 42,  author: 'alice',   branch: 'feature/oauth2',          title: 'Migrate auth to OAuth2 — full rewrite',             active: h(0.5), score: 0.99, stale: 0, draft: 0, review: 'APPROVED',           ci: 'success', approvals: 3 },
  { pr: 87,  author: 'charlie', branch: 'feature/payments-schema', title: 'Add payment tables + DB connection pool tuning',    active: h(2),   score: 0.90, stale: 0, draft: 0, review: null,                 ci: 'pending', approvals: 0 },
  { pr: 91,  author: 'diana',   branch: 'feature/user-mgmt',       title: 'User management endpoints + admin panel API',       active: h(1),   score: 0.85, stale: 0, draft: 1, review: null,                 ci: 'success', approvals: 0 },
  { pr: 93,  author: 'bob',     branch: 'feature/stripe-billing',  title: 'Stripe billing integration — subscriptions + invoices', active: h(3),score: 0.82, stale: 0, draft: 0, review: 'CHANGES_REQUESTED', ci: 'failure', approvals: 0 },
  { pr: 95,  author: 'lostboi', branch: 'fix/rate-limiter',        title: 'Fix rate limiter edge case on burst traffic',       active: h(1),   score: 0.95, stale: 0, draft: 0, review: 'APPROVED',           ci: 'success', approvals: 2 },
];

const insertPR = db.prepare(`
  INSERT OR REPLACE INTO pull_requests
    (repo, pr_number, author_login, title, head_branch, base_branch, head_repo, state,
     last_commit_at, last_commit_sha, merge_base_sha, activity_score, is_stale, updated_at,
     is_draft, review_decision, ci_status, approvals_count)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, 'abc123', 'def456', ?, ?, ?, ?, ?, ?, ?)
`);

for (const p of prs) {
  insertPR.run(REPO, p.pr, p.author, p.title, p.branch, 'main', REPO, p.active, p.score, p.stale, now, p.draft, p.review, p.ci, p.approvals);
}

// ═══════════════════════════════════════════════════════════════════════════
// FILE TOUCH INDEX — who's editing what, with line ranges
// ═══════════════════════════════════════════════════════════════════════════

const touches = [
  // ── alice (PR #42): OAuth2 migration — big, touches auth + routes + config + types ──
  { file: 'src/auth/handler.ts',   br: 'feature/oauth2',          pr: 42, auth: 'alice',   add: 120, del: 45,  ranges: [[10,180]]      },
  { file: 'src/api/routes.ts',     br: 'feature/oauth2',          pr: 42, auth: 'alice',   add: 35,  del: 10,  ranges: [[200,250]]     },
  { file: 'src/config/app.ts',     br: 'feature/oauth2',          pr: 42, auth: 'alice',   add: 8,   del: 0,   ranges: [[5,15]]        },
  { file: 'src/auth/oauth2.ts',    br: 'feature/oauth2',          pr: 42, auth: 'alice',   add: 200, del: 0,   ranges: [[1,200]]       },
  { file: 'src/types/auth.ts',     br: 'feature/oauth2',          pr: 42, auth: 'alice',   add: 30,  del: 15,  ranges: [[1,50]]        },
  { file: 'package.json',          br: 'feature/oauth2',          pr: 42, auth: 'alice',   add: 5,   del: 1,   ranges: [[15,25]]       },

  // ── charlie (PR #87): Payment schema + pool — overlaps bob on migrations + payment model ──
  { file: 'db/migrations/0042_add_payments.sql', br: 'feature/payments-schema', pr: 87, auth: 'charlie', add: 80, del: 0,  ranges: [[1,80]]   },
  { file: 'src/config/app.ts',     br: 'feature/payments-schema', pr: 87, auth: 'charlie', add: 12,  del: 3,   ranges: [[45,60]]       },
  { file: 'src/models/payment.ts', br: 'feature/payments-schema', pr: 87, auth: 'charlie', add: 120, del: 0,   ranges: [[1,120]]       },
  { file: 'src/utils/logger.ts',   br: 'feature/payments-schema', pr: 87, auth: 'charlie', add: 10,  del: 5,   ranges: [[30,45]]       },
  { file: 'src/db/pool.ts',        br: 'feature/payments-schema', pr: 87, auth: 'charlie', add: 20,  del: 8,   ranges: [[1,35]]        },
  { file: 'package.json',          br: 'feature/payments-schema', pr: 87, auth: 'charlie', add: 3,   del: 1,   ranges: [[30,35]]       },

  // ── diana (PR #91): User management — COLLIDES with alice on auth/handler.ts + routes ──
  { file: 'src/auth/handler.ts',   br: 'feature/user-mgmt',       pr: 91, auth: 'diana',   add: 40,  del: 15,  ranges: [[45,120]]      },
  { file: 'src/api/routes.ts',     br: 'feature/user-mgmt',       pr: 91, auth: 'diana',   add: 25,  del: 5,   ranges: [[180,220]]     },
  { file: 'src/api/users.ts',      br: 'feature/user-mgmt',       pr: 91, auth: 'diana',   add: 150, del: 0,   ranges: [[1,150]]       },
  { file: 'src/types/user.ts',     br: 'feature/user-mgmt',       pr: 91, auth: 'diana',   add: 40,  del: 0,   ranges: [[1,40]]        },

  // ── bob (PR #93): Stripe billing — COLLIDES with charlie on migration + models ──
  { file: 'db/migrations/0042_add_payments.sql', br: 'feature/stripe-billing', pr: 93, auth: 'bob', add: 30, del: 10, ranges: [[20,60]]  },
  { file: 'src/api/routes.ts',     br: 'feature/stripe-billing',  pr: 93, auth: 'bob',     add: 28,  del: 0,   ranges: [[260,300]]     },
  { file: 'src/api/billing.ts',    br: 'feature/stripe-billing',  pr: 93, auth: 'bob',     add: 180, del: 0,   ranges: [[1,180]]       },
  { file: 'src/models/payment.ts', br: 'feature/stripe-billing',  pr: 93, auth: 'bob',     add: 45,  del: 10,  ranges: [[80,140]]      },
  { file: 'src/config/app.ts',     br: 'feature/stripe-billing',  pr: 93, auth: 'bob',     add: 10,  del: 2,   ranges: [[25,40]]       },
  { file: 'src/types/billing.ts',  br: 'feature/stripe-billing',  pr: 93, auth: 'bob',     add: 60,  del: 0,   ranges: [[1,60]]        },
  { file: 'package.json',          br: 'feature/stripe-billing',  pr: 93, auth: 'bob',     add: 4,   del: 1,   ranges: [[20,28]]       },

  // ── lostboi (PR #95): Rate limiter fix — clean, isolated ──
  { file: 'src/daemon/rate-limiter.ts', br: 'fix/rate-limiter',   pr: 95, auth: 'lostboi', add: 15,  del: 8,   ranges: [[55,80]]       },
  { file: 'src/daemon/sync-loop.ts',    br: 'fix/rate-limiter',   pr: 95, auth: 'lostboi', add: 10,  del: 5,   ranges: [[120,140]]     },
];

const insertTouch = db.prepare(`
  INSERT OR REPLACE INTO file_touch_index
    (file_path, repo, branch, pr_number, author_login, additions, deletions, updated_at, line_ranges)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

for (const t of touches) {
  const prObj = prs.find(p => p.pr === t.pr);
  insertTouch.run(t.file, REPO, t.br, t.pr, t.auth, t.add, t.del, prObj.active, t.ranges ? JSON.stringify(t.ranges) : null);
}

// ═══════════════════════════════════════════════════════════════════════════
// CONFLICT ALERTS — the drama
// ═══════════════════════════════════════════════════════════════════════════

const conflicts = [
  // ── CRITICAL: alice (approved, merging soon!) vs diana (draft, same lines) ──
  {
    id: 'cfl-auth-war',
    branch_a: 'feature/oauth2', branch_b: 'feature/user-mgmt',
    pr_a: 42, pr_b: 91, author_a: 'alice', author_b: 'diana',
    files: ['src/auth/handler.ts', 'src/api/routes.ts'],
    severity: 'critical',
    reasons: [
      'Overlapping lines L45-L120 on src/auth/handler.ts',
      'Overlapping lines L200-L220 on src/api/routes.ts',
      '2 shared files across auth and API layers',
      'PR #42 is APPROVED + CI green — likely merging TODAY',
      'If #42 merges first, diana\'s branch will have massive rebase conflicts',
    ],
    at: h(0.5),
  },
  // ── HIGH: charlie vs bob — both building payment features on same tables ──
  {
    id: 'cfl-payment-clash',
    branch_a: 'feature/payments-schema', branch_b: 'feature/stripe-billing',
    pr_a: 87, pr_b: 93, author_a: 'charlie', author_b: 'bob',
    files: ['db/migrations/0042_add_payments.sql', 'src/models/payment.ts', 'src/config/app.ts', 'package.json'],
    severity: 'high',
    reasons: [
      'Overlapping lines L20-L60 on db/migrations/0042_add_payments.sql',
      'Overlapping lines L80-L120 on src/models/payment.ts',
      'touches critical file(s): db/migrations/0042_add_payments.sql, package.json',
      '4 shared files — high coupling between both PRs',
      'high change volume (343 lines combined)',
    ],
    at: h(1),
  },
  // ── MEDIUM: alice vs bob — config + deps overlap ──
  {
    id: 'cfl-config-deps',
    branch_a: 'feature/oauth2', branch_b: 'feature/stripe-billing',
    pr_a: 42, pr_b: 93, author_a: 'alice', author_b: 'bob',
    files: ['package.json', 'src/config/app.ts'],
    severity: 'medium',
    reasons: [
      'Both adding dependencies to package.json (different sections)',
      'Both adding config keys to src/config/app.ts (different sections)',
      'touches high-risk config file(s)',
      'PR #42 is approved — will merge first, bob needs to rebase after',
    ],
    at: h(2),
  },
  // ── LOW: alice vs charlie — only package.json overlap ──
  {
    id: 'cfl-pkg-minor',
    branch_a: 'feature/oauth2', branch_b: 'feature/payments-schema',
    pr_a: 42, pr_b: 87, author_a: 'alice', author_b: 'charlie',
    files: ['package.json'],
    severity: 'low',
    reasons: [
      'Both editing package.json but in different line ranges (L15-25 vs L30-35)',
      'Low risk — likely auto-resolvable by git',
    ],
    at: h(3),
  },
];

const insertConflict = db.prepare(`
  INSERT OR REPLACE INTO conflict_alerts
    (id, repo, branch_a, branch_b, pr_number_a, pr_number_b,
     author_a, author_b, shared_files, severity, reasons, detected_at, acknowledged_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
`);

for (const c of conflicts) {
  insertConflict.run(c.id, REPO, c.branch_a, c.branch_b, c.pr_a, c.pr_b, c.author_a, c.author_b, JSON.stringify(c.files), c.severity, JSON.stringify(c.reasons), c.at);
}

// ═══════════════════════════════════════════════════════════════════════════
// FILE HISTORY — merged PRs for authority/ownership data
// ═══════════════════════════════════════════════════════════════════════════

const history = [
  // lostboi: heavy auth + API history (the actual owner of these files)
  { file: 'src/auth/handler.ts',        author: 'lostboi', pr: 20, merged: d(5),  add: 80,  del: 30 },
  { file: 'src/auth/handler.ts',        author: 'lostboi', pr: 25, merged: d(12), add: 45,  del: 20 },
  { file: 'src/auth/handler.ts',        author: 'lostboi', pr: 31, merged: d(20), add: 60,  del: 15 },
  { file: 'src/auth/handler.ts',        author: 'lostboi', pr: 35, merged: d(30), add: 35,  del: 10 },
  { file: 'src/auth/handler.ts',        author: 'lostboi', pr: 38, merged: d(45), add: 90,  del: 40 },
  { file: 'src/api/routes.ts',          author: 'lostboi', pr: 20, merged: d(5),  add: 30,  del: 10 },
  { file: 'src/api/routes.ts',          author: 'lostboi', pr: 25, merged: d(12), add: 50,  del: 20 },
  { file: 'src/api/routes.ts',          author: 'lostboi', pr: 31, merged: d(20), add: 40,  del: 15 },
  { file: 'src/api/routes.ts',          author: 'lostboi', pr: 35, merged: d(30), add: 25,  del: 5  },
  { file: 'src/config/app.ts',          author: 'lostboi', pr: 25, merged: d(12), add: 15,  del: 5  },
  { file: 'src/config/app.ts',          author: 'lostboi', pr: 31, merged: d(20), add: 20,  del: 8  },
  { file: 'src/utils/logger.ts',        author: 'lostboi', pr: 20, merged: d(5),  add: 10,  del: 5  },
  { file: 'src/utils/logger.ts',        author: 'lostboi', pr: 31, merged: d(20), add: 15,  del: 3  },
  { file: 'src/daemon/rate-limiter.ts',  author: 'lostboi', pr: 25, merged: d(12), add: 40,  del: 15 },
  { file: 'src/daemon/rate-limiter.ts',  author: 'lostboi', pr: 31, merged: d(20), add: 25,  del: 10 },
  { file: 'src/daemon/rate-limiter.ts',  author: 'lostboi', pr: 35, merged: d(30), add: 30,  del: 8  },
  { file: 'src/daemon/sync-loop.ts',     author: 'lostboi', pr: 20, merged: d(5),  add: 20,  del: 10 },
  { file: 'src/daemon/sync-loop.ts',     author: 'lostboi', pr: 35, merged: d(30), add: 35,  del: 12 },

  // alice: auth contributor (second to lostboi)
  { file: 'src/auth/handler.ts',        author: 'alice',   pr: 30, merged: d(15), add: 45,  del: 20 },
  { file: 'src/auth/handler.ts',        author: 'alice',   pr: 36, merged: d(35), add: 30,  del: 10 },
  { file: 'src/types/auth.ts',          author: 'alice',   pr: 30, merged: d(15), add: 25,  del: 8  },
  { file: 'src/types/auth.ts',          author: 'alice',   pr: 36, merged: d(35), add: 40,  del: 15 },
  { file: 'src/types/auth.ts',          author: 'alice',   pr: 39, merged: d(50), add: 35,  del: 12 },
  { file: 'src/api/routes.ts',          author: 'alice',   pr: 36, merged: d(35), add: 20,  del: 5  },

  // bob: billing history
  { file: 'src/api/billing.ts',         author: 'bob',     pr: 33, merged: d(22), add: 60,  del: 0  },
  { file: 'src/api/billing.ts',         author: 'bob',     pr: 37, merged: d(40), add: 40,  del: 10 },

  // charlie: DB/infra
  { file: 'src/db/pool.ts',             author: 'charlie', pr: 28, merged: d(18), add: 35,  del: 10 },
  { file: 'src/db/pool.ts',             author: 'charlie', pr: 34, merged: d(28), add: 20,  del: 5  },

  // diana: relatively new, less history
  { file: 'src/api/routes.ts',          author: 'diana',   pr: 32, merged: d(25), add: 15,  del: 5  },
];

const insertHistory = db.prepare(`
  INSERT OR REPLACE INTO file_history
    (file_path, repo, author_login, pr_number, merged_at, additions, deletions)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

for (const h of history) {
  insertHistory.run(h.file, REPO, h.author, h.pr, h.merged, h.add, h.del);
}

// ═══════════════════════════════════════════════════════════════════════════
// HARVESTED DECISIONS — real team decisions extracted from PR bodies
// ═══════════════════════════════════════════════════════════════════════════

const decisions = [
  {
    id: 'dec-oauth2',
    pr: 38,
    title: 'Migrate all auth to OAuth2 by end of Q3',
    body: 'Decision: We are migrating all authentication to OAuth2. The auth/handler.ts will be fully rewritten. All session-based auth will be removed. JWT tokens with refresh rotation. Timeline: complete by end of Q3. Owner: alice.',
    at: d(21),
  },
  {
    id: 'dec-pin-deps',
    pr: 29,
    title: 'Pin all dependencies to exact versions',
    body: 'Decision: All entries in package.json must use exact versions (no ^ or ~). This prevents surprise breakage from minor/patch updates. Enforced by CI lint check.',
    at: d(35),
  },
  {
    id: 'dec-zod-validation',
    pr: 35,
    title: 'Use Zod for all API input validation',
    body: 'Decision: All API routes in src/api/routes.ts must validate inputs using Zod schemas. No manual validation. Runtime safety + TypeScript inference. Existing Express routes migrated in auth-refactor PR.',
    at: d(28),
  },
  {
    id: 'dec-argon2',
    pr: 38,
    title: 'Use Argon2id for all password hashing',
    body: 'Decision: Replace bcrypt with Argon2id in auth/handler.ts. Argon2id is memory-hard, resists GPU attacks. Config: m=65536, t=3, p=4. Migration path: re-hash on next login.',
    at: d(21),
  },
  {
    id: 'dec-pool-config',
    pr: 34,
    title: 'DB connection pool: min 2, max 10, idle timeout 30s',
    body: 'Decision: The database connection pool in src/db/pool.ts should use: min=2, max=10, idleTimeoutMs=30000. Based on load testing showing optimal throughput at these settings.',
    at: d(28),
  },
];

const insertDecision = db.prepare(`
  INSERT OR REPLACE INTO harvested_decisions
    (id, repo, pr_number, title, body, detected_at, accepted)
  VALUES (?, ?, ?, ?, ?, ?, 1)
`);

for (const dec of decisions) {
  insertDecision.run(dec.id, REPO, dec.pr, dec.title, dec.body, dec.at);
}

// ═══════════════════════════════════════════════════════════════════════════
// PR FILE PATCHES — actual diff content
// ═══════════════════════════════════════════════════════════════════════════

const patches = [
  // ── alice PR #42: auth/handler.ts — OAuth2 migration ──
  { pr: 42, file: 'src/auth/handler.ts', add: 120, del: 45, patch: `@@ -10,45 +10,120 @@ import { Request, Response } from 'express';
-import { validateSession } from './session';
-import { hashPassword } from 'bcrypt';
-
-export function authenticateRequest(req: Request): boolean {
-  const session = req.cookies?.session_id;
-  if (!session) return false;
-  return validateSession(session);
-}
-
-export async function handleLogin(req: Request, res: Response) {
-  const { email, password } = req.body;
-  const user = await db.findUser(email);
-  if (!user) return res.status(401).json({ error: 'Invalid credentials' });
-  const valid = await bcrypt.compare(password, user.password_hash);
-  if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
-  const sessionId = crypto.randomUUID();
-  await db.createSession(sessionId, user.id);
-  res.cookie('session_id', sessionId, { httpOnly: true, secure: true });
-  return res.json({ user: { id: user.id, email: user.email } });
-}
+import { OAuth2Client } from '@auth/oauth2';
+import { generateTokenPair, verifyAccessToken } from './jwt';
+import { Argon2id } from '@auth/argon2';
+
+const oauth = new OAuth2Client({
+  clientId: process.env.OAUTH_CLIENT_ID!,
+  clientSecret: process.env.OAUTH_SECRET!,
+  redirectUri: '/api/auth/callback',
+});
+
+const argon2 = new Argon2id({ memoryCost: 65536, timeCost: 3, parallelism: 4 });
+
+export async function handleOAuthCallback(req: Request, res: Response) {
+  const { code, state } = req.query;
+  if (!code) return res.status(400).json({ error: 'Missing authorization code' });
+
+  const tokens = await oauth.exchangeCode(code as string);
+  const { accessToken, refreshToken } = await generateTokenPair({
+    sub: tokens.claims.sub,
+    email: tokens.claims.email,
+    scope: tokens.scope,
+  });
+
+  res.cookie('access_token', accessToken, { httpOnly: true, secure: true, sameSite: 'lax' });
+  res.cookie('refresh_token', refreshToken, { httpOnly: true, secure: true, sameSite: 'lax' });
+  return res.redirect(state as string || '/');
+}
+
+export async function validateRequest(req: Request): Promise<TokenPayload | null> {
+  const token = req.headers.authorization?.replace('Bearer ', '')
+    ?? req.cookies?.access_token;
+  if (!token) return null;
+  return verifyAccessToken(token);
+}
+
+export async function handleTokenRefresh(req: Request, res: Response) {
+  const refreshToken = req.cookies?.refresh_token;
+  if (!refreshToken) return res.status(401).json({ error: 'No refresh token' });
+  // Token rotation: issue new pair, invalidate old refresh token
+  const payload = await verifyRefreshToken(refreshToken);
+  if (!payload) return res.status(401).json({ error: 'Invalid refresh token' });
+  const newTokens = await generateTokenPair(payload);
+  res.cookie('access_token', newTokens.accessToken, { httpOnly: true, secure: true });
+  res.cookie('refresh_token', newTokens.refreshToken, { httpOnly: true, secure: true });
+  return res.json({ ok: true });
+}` },

  // ── diana PR #91: auth/handler.ts — user management additions ──
  { pr: 91, file: 'src/auth/handler.ts', add: 40, del: 15, patch: `@@ -45,15 +45,40 @@ import { Request, Response } from 'express';
-export function getSessionUser(req: Request): User | null {
-  const session = req.cookies?.session_id;
-  if (!session) return null;
-  return db.getUserBySession(session);
-}
+import { UserService } from '../services/user';
+
+const userService = new UserService();
+
+export async function handleGetCurrentUser(req: Request, res: Response) {
+  const session = req.cookies?.session_id;
+  if (!session) return res.status(401).json({ error: 'Not authenticated' });
+  const user = await userService.getBySession(session);
+  if (!user) return res.status(401).json({ error: 'Session expired' });
+  return res.json({ user: userService.sanitize(user) });
+}
+
+export async function handleUpdateUser(req: Request, res: Response) {
+  const session = req.cookies?.session_id;
+  if (!session) return res.status(401).json({ error: 'Not authenticated' });
+  const user = await userService.getBySession(session);
+  if (!user) return res.status(401).json({ error: 'Session expired' });
+  const updated = await userService.update(user.id, req.body);
+  return res.json({ user: userService.sanitize(updated) });
+}
+
+export async function handleListUsers(req: Request, res: Response) {
+  const session = req.cookies?.session_id;
+  if (!session) return res.status(401).json({ error: 'Not authenticated' });
+  const admin = await userService.getBySession(session);
+  if (!admin?.isAdmin) return res.status(403).json({ error: 'Admin only' });
+  const users = await userService.list(req.query);
+  return res.json({ users: users.map(u => userService.sanitize(u)) });
+}` },

  // ── charlie PR #87: migration file ──
  { pr: 87, file: 'db/migrations/0042_add_payments.sql', add: 80, del: 0, patch: `@@ -0,0 +1,80 @@
+-- Migration: Add payment tables for billing system
+-- Author: charlie
+-- Date: 2026-04-08
+
+CREATE TABLE IF NOT EXISTS payment_plans (
+  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
+  name TEXT NOT NULL,
+  price_cents INTEGER NOT NULL,
+  interval TEXT NOT NULL CHECK (interval IN ('month', 'year')),
+  features JSONB NOT NULL DEFAULT '[]',
+  is_active BOOLEAN NOT NULL DEFAULT true,
+  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
+);
+
+CREATE TABLE IF NOT EXISTS subscriptions (
+  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
+  user_id UUID NOT NULL REFERENCES users(id),
+  plan_id UUID NOT NULL REFERENCES payment_plans(id),
+  status TEXT NOT NULL CHECK (status IN ('active', 'canceled', 'past_due', 'trialing')),
+  current_period_start TIMESTAMPTZ NOT NULL,
+  current_period_end TIMESTAMPTZ NOT NULL,
+  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
+  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
+);
+
+CREATE INDEX idx_subscriptions_user ON subscriptions(user_id);
+CREATE INDEX idx_subscriptions_status ON subscriptions(status);` },

  // ── bob PR #93: same migration file (CONFLICT) ──
  { pr: 93, file: 'db/migrations/0042_add_payments.sql', add: 30, del: 10, patch: `@@ -20,10 +20,30 @@
-CREATE TABLE IF NOT EXISTS subscriptions (
-  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
-  user_id UUID NOT NULL REFERENCES users(id),
-  plan_id UUID NOT NULL,
-  status TEXT NOT NULL DEFAULT 'active',
-  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
-);
+CREATE TABLE IF NOT EXISTS subscriptions (
+  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
+  user_id UUID NOT NULL REFERENCES users(id),
+  plan_id UUID NOT NULL REFERENCES payment_plans(id),
+  stripe_subscription_id TEXT UNIQUE,
+  stripe_customer_id TEXT NOT NULL,
+  status TEXT NOT NULL CHECK (status IN ('active', 'canceled', 'past_due', 'trialing', 'incomplete')),
+  current_period_start TIMESTAMPTZ NOT NULL,
+  current_period_end TIMESTAMPTZ NOT NULL,
+  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
+  trial_end TIMESTAMPTZ,
+  metadata JSONB DEFAULT '{}',
+  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
+  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
+);
+
+CREATE TABLE IF NOT EXISTS invoices (
+  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
+  subscription_id UUID NOT NULL REFERENCES subscriptions(id),
+  stripe_invoice_id TEXT UNIQUE,
+  amount_cents INTEGER NOT NULL,
+  status TEXT NOT NULL CHECK (status IN ('draft', 'open', 'paid', 'void', 'uncollectible')),
+  due_date TIMESTAMPTZ,
+  paid_at TIMESTAMPTZ,
+  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
+);` },
];

const insertPatch = db.prepare(`
  INSERT OR REPLACE INTO pr_file_patches
    (repo, pr_number, file_path, patch, additions, deletions, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

for (const p of patches) {
  insertPatch.run(REPO, p.pr, p.file, p.patch, p.add, p.del, now);
}

// ═══════════════════════════════════════════════════════════════════════════
// PR REVIEW COMMENTS — line-level review feedback
// ═══════════════════════════════════════════════════════════════════════════

const reviewComments = [
  // ── Comments on alice's PR #42 auth/handler.ts ──
  { pr: 42, file: 'src/auth/handler.ts', author: 'lostboi', line: 67, body: 'Make sure token refresh handles the edge case where the refresh token itself has expired. We had a P0 incident last month when sessions expired mid-request and the refresh logic threw an unhandled rejection.', at: h(4) },
  { pr: 42, file: 'src/auth/handler.ts', author: 'lostboi', line: 45, body: 'Good — using Argon2id with these params matches our team decision from PR #38. The memory cost of 64MB is correct for our infra.', at: h(3) },
  { pr: 42, file: 'src/auth/handler.ts', author: 'bob', line: 120, body: 'Will the billing API need to call validateRequest() too? My Stripe webhook handler in billing.ts currently uses a different auth check.', at: h(2) },
  { pr: 42, file: 'src/api/routes.ts', author: 'lostboi', line: 210, body: 'These new OAuth routes need rate limiting before prod. The old session routes had a 10req/s limit per IP — we should carry that over.', at: h(5) },
  { pr: 42, file: 'src/api/routes.ts', author: 'diana', line: 205, body: 'I need to add user management routes in this same area (L180-L220). Can we coordinate? My PR #91 will conflict here.', at: h(1) },

  // ── Comments on diana's PR #91 ──
  { pr: 91, file: 'src/auth/handler.ts', author: 'lostboi', line: 55, body: "Diana — heads up, alice's OAuth2 PR #42 is about to merge and it completely rewrites the auth flow. Your session-based code here won't work after that. You'll need to switch to oauth.validateToken() instead of validateSession().", at: h(2) },

  // ── Comments on charlie's PR #87 migration ──
  { pr: 87, file: 'db/migrations/0042_add_payments.sql', author: 'bob', line: 25, body: "We need stripe_subscription_id and stripe_customer_id columns on the subscriptions table. I'm adding them in my PR #93 — can we sync on this so we don't have conflicting migrations?", at: h(6) },
  { pr: 87, file: 'db/migrations/0042_add_payments.sql', author: 'lostboi', line: 1, body: 'This migration number (0042) is also being used by bob\'s PR #93. One of you needs to renumber. Whoever merges second will hit a "migration already applied" error.', at: h(4) },

  // ── Comments on bob's PR #93 ──
  { pr: 93, file: 'db/migrations/0042_add_payments.sql', author: 'charlie', line: 20, body: "Bob — I already have the subscriptions table definition in my PR #87. Let's not duplicate it. Can you add your Stripe-specific columns as ALTER TABLE statements instead?", at: h(3) },
  { pr: 93, file: 'src/models/payment.ts', author: 'lostboi', line: 90, body: 'The Stripe webhook signature verification should happen BEFORE you parse the body. Right now you\'re parsing first then verifying — if verification fails you\'ve already processed untrusted input.', at: h(5) },
];

let commentId = 10000;
const insertComment = db.prepare(`
  INSERT OR REPLACE INTO pr_review_comments
    (id, repo, pr_number, comment_id, author, body, file_path, line_number, side, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RIGHT', ?, ?)
`);

for (const c of reviewComments) {
  const id = `cmt-${commentId++}`;
  insertComment.run(id, REPO, c.pr, commentId, c.author, c.body, c.file, c.line, c.at, c.at);
}

// ═══════════════════════════════════════════════════════════════════════════
// CONTEXT CACHE + TEAM STATE
// ═══════════════════════════════════════════════════════════════════════════

const contextContent = `## Team Status — acme-corp/platform

**5 developers, 5 open PRs, 4 conflicts detected (1 CRITICAL)**

### CRITICAL — Coordinate Immediately
- **alice** (PR #42 OAuth2 migration) vs **diana** (PR #91 user management)
  Both rewriting src/auth/handler.ts and src/api/routes.ts.
  Alice is APPROVED + CI green — will merge soon. Diana is still in draft.
  **Diana must rebase after alice merges, or her branch is dead.**

### HIGH — Needs Attention
- **charlie** (PR #87 payment schema) vs **bob** (PR #93 Stripe billing)
  Both editing the same migration file + payment model + config + deps.
  4 shared files. Need to agree on migration order.

### Who's Doing What
- alice: OAuth2 full rewrite (6 files, APPROVED, merging today)
- bob: Stripe billing (7 files, CHANGES_REQUESTED, CI failing)
- charlie: Payment DB + pool tuning (6 files, pending review)
- diana: User management (4 files, draft)
- lostboi: Rate limiter fix (2 files, APPROVED, ready to merge)
`;

db.prepare(`
  INSERT OR REPLACE INTO context_cache (repo, tier, content, team_state_hash, generated_at, token_count)
  VALUES (?, 'standard', ?, 'mock-warzone-v2', ?, 450)
`).run(REPO, contextContent, now);

db.prepare(`
  INSERT OR REPLACE INTO team_state (repo, state_hash, updated_at) VALUES (?, 'mock-warzone-v2', ?)
`).run(REPO, now);

db.prepare(`
  INSERT OR REPLACE INTO user_checkpoints (repo, last_active_at, last_seen_merged_at)
  VALUES (?, ?, ?)
`).run(REPO, d(1), d(5));

// ═══════════════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════════════

console.log(`\n✓ Seeded WARZONE scenario for ${REPO}\n`);
console.log(`  CAST:`);
console.log(`    lostboi  — senior, owns auth+API, fixing rate limiter`);
console.log(`    alice    — OAuth2 migration, APPROVED, about to merge`);
console.log(`    bob      — Stripe billing, CHANGES_REQUESTED, CI failing`);
console.log(`    charlie  — Payment schema + pool, pending review`);
console.log(`    diana    — User management, draft, collides with alice`);
console.log(`\n  DATA:`);
console.log(`    ${prs.length} PRs`);
console.log(`    ${touches.length} file touches across 16 unique files`);
console.log(`    ${conflicts.length} conflicts (1 critical, 1 high, 1 medium, 1 low)`);
console.log(`    ${history.length} file_history entries (authority/ownership)`);
console.log(`    ${decisions.length} harvested decisions`);
console.log(`\n  CONFLICTS:`);
console.log(`    CRITICAL  alice (#42) ↔ diana (#91) — auth/handler.ts + api/routes.ts`);
console.log(`    HIGH      charlie (#87) ↔ bob (#93) — migrations + payment model + config + package.json`);
console.log(`    MEDIUM    alice (#42) ↔ bob (#93) — package.json + config/app.ts`);
console.log(`    LOW       alice (#42) ↔ charlie (#87) — package.json only`);
console.log(`\n  NODE INSPECTOR HIGHLIGHTS:`);
console.log(`    src/auth/handler.ts    → COLLISION RISK, 2 devs, alice about to merge, lostboi is authority`);
console.log(`    db/migrations/0042...  → COLLISION RISK, 2 devs, charlie vs bob`);
console.log(`    src/config/app.ts      → SHARED FILE, 3 devs (alice, charlie, bob), no line overlap`);
console.log(`    src/api/routes.ts      → OVERLAP, 3 devs, alice↔diana conflict at L200-L220`);
console.log(`    src/utils/logger.ts    → CLEAR, only charlie, lostboi is authority`);
console.log(`    package.json           → OVERLAP, 3 devs, multiple conflicts`);
console.log(`    src/daemon/rate-limiter.ts → CLEAR, only lostboi, fully owned`);
console.log('');

db.close();
