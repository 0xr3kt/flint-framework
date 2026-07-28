<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-5.x-white?style=flat-square&logo=typescript&logoColor=black&color=white&labelColor=black" />
  <img src="https://img.shields.io/badge/Node.js-22+-white?style=flat-square&logo=nodedotjs&logoColor=black&color=white&labelColor=black" />
  <img src="https://img.shields.io/badge/SQLite-WAL-white?style=flat-square&logo=sqlite&logoColor=black&color=white&labelColor=black" />
  <img src="https://img.shields.io/badge/MCP-Compatible-white?style=flat-square&color=white&labelColor=black" />
  <img src="https://img.shields.io/badge/License-MIT-white?style=flat-square&color=white&labelColor=black" />
</p>

<h1 align="center">DevSync</h1>

<p align="center">
  <strong>Local-first team awareness for AI-powered dev teams.</strong><br/>
  Know what your teammates are doing. Catch conflicts before they happen. Ship faster.
</p>

---

## The Problem

You're a team of 5 developers. Everyone is using AI agents — Claude Code, Cursor, Copilot. You're all moving fast. But nobody knows what anyone else is doing.

Alice is refactoring `auth.ts` on her branch. Bob is also touching `auth.ts` on his branch. Neither knows. Both push. Merge conflict. Hours of work wasted.

**DevSync fixes this.** Every developer gets real-time awareness of the entire team — who is working on what, where the conflicts are, and what decisions have been made. No central server. No Slack messages. Just run one command.

---

## How It Works (5-Developer Example)

Here's a real scenario with a team of 5 working on a web app.

### The Team

| Developer | Branch | Working On |
|-----------|--------|------------|
| Alice | `feature/auth-refactor` | Rewriting login flow |
| Bob | `feature/api-v2` | New API endpoints |
| Charlie | `fix/payment-bug` | Fixing checkout crash |
| Diana | `feature/dashboard` | New admin dashboard |
| Eve | `feature/auth-oauth` | Adding OAuth providers |

### Setup (one time, 30 seconds per person)

Every developer runs the same two commands in the repo:

```bash
npm install -g devsync
cd your-project
devsync init
```

That's it. DevSync detects the GitHub remote, authenticates with GitHub, patches your AI IDE config, and starts syncing. There is no central server to set up, no accounts to create, no invites to send.

```
$ devsync init

  ⚡ DevSync — Team awareness for AI-powered dev teams
  ──────────────────────────────────────────────────

  ✓ Repo: acme-corp/web-app
  ✓ Authenticated as @alice
  ✓ Found 5 collaborators: @alice, @bob, @charlie, @diana, @eve
  ✓ 4 open PRs detected
  ✓ Claude Code MCP config patched
  ✓ Daemon installed — starts automatically on login

  ✓ DevSync is ready, @alice!
```

Teammates don't need to "add" each other. If you have push access to the repo, DevSync sees you. GitHub is the connection layer.

### What Each Developer Sees

Once all 5 devs have run `devsync init`, here's what happens.

**Alice** opens her terminal and runs `devsync`:

```
⚡ DevSync  web-app  12s ago
 1:Team  2:Conflicts  3:HotZones  4:Decide  5:Context  6:Activity  7:Before
────────────────────────────────────────────────────────────────────────────

YOU  feature/auth-refactor  PR #42
    ⚠ high conflict with @eve

Active PRs (4)
 ⚠ #42    @alice          active   feature/auth-refactor        2m ago
 ⚠ #45    @eve            active   feature/auth-oauth           15m ago
 · #43    @bob            active   feature/api-v2               1h ago
 · #44    @diana          active   feature/dashboard            3h ago

Stale (1)
 · #38    @charlie        stale    fix/payment-bug              8d ago

1-7 switch  Tab cycle  r refresh  q quit
```

Alice immediately sees she has a **high severity conflict with Eve** — they're both touching auth files. She can press `2` to see the details:

```
1 conflict detected

[HIGH] [YOURS]  @alice ↔ @eve
  feature/auth-refactor  vs  feature/auth-oauth
  src/auth/session.ts  ·  src/auth/providers.ts  ·  src/auth/middleware.ts
```

She presses `3` to see Hot Zones — which directories have the most activity:

```
Directory Activity Heatmap

src/auth/                    ████████████ 2 PRs  high
src/api/                     ██████░░░░░░ 1 PR
src/components/dashboard/    ██████░░░░░░ 1 PR
src/payments/                ███░░░░░░░░░ 1 PR
```

She presses `5` to see the AI context summary:

```
# Team Context: acme-corp/web-app

Active PRs (4):
• @alice: feature/auth-refactor — "Rewrite login flow" (2m ago)
• @eve: feature/auth-oauth — "Add OAuth providers" (15m ago)
• @bob: feature/api-v2 — "New REST endpoints" (1h ago)
• @diana: feature/dashboard — "Admin dashboard" (3h ago)

⚠ Conflicts (1):
• HIGH: @alice ↔ @eve — both touching src/auth/ (3 shared files)

Team decisions:
• [architecture] Use Zod for all input validation — @bob
• [constraint] No breaking changes to /api/v1 — @alice
```

### What the AI Agent Sees

When Alice asks her AI agent (Claude Code, Cursor, etc.) to write code, the agent automatically gets team context via MCP:

```
Alice: "Refactor the login function in auth/session.ts"

Claude Code [internally calls devsync.context]:
  "I can see that @eve is also modifying auth/session.ts
   in PR #45 (feature/auth-oauth). There's a HIGH severity
   conflict detected. I'll make sure my changes are compatible
   with her OAuth provider additions.

   Team decision: use Zod for input validation.

   Let me refactor the login function..."
```

The AI agent calls `devsync.who_is_on` before touching any file:

```
Alice: "Add rate limiting to the API"

Claude Code [internally calls devsync.who_is_on("src/api/")]:
  "@bob has an open PR (#43) touching src/api/ with new
   endpoints. I'll add rate limiting in a way that works
   with his changes."
```

### The Daily Workflow

```
Morning — Alice opens her laptop
├── DevSync daemon auto-starts (systemd/LaunchAgent)
├── Daemon syncs from GitHub (every 30s)
├── Cache is warm by the time she opens her IDE
│
├── Alice: "devsync" → sees team dashboard
├── Alice: starts coding
│   └── AI agent auto-checks team state before every edit
│
├── Bob pushes a new commit
│   └── Alice's daemon picks it up in ~30 seconds
│   └── New conflict detected → shows up in Alice's dashboard
│
├── Team standup
│   └── Alice: "devsync prs" → instant summary of all open work
│   └── Alice: "devsync conflicts --mine" → what she needs to resolve
│
├── Alice finishes her PR
│   └── AI agent: "Before you push — Eve's PR touches 3 of your
│       files. Consider coordinating merge order."
│
Evening — Alice closes laptop
└── Daemon stops. Cache persists. Tomorrow it starts fresh.
```

### How Teammates Connect (Diagram)

There is no peer-to-peer connection. GitHub is the shared layer.

```
    Alice's laptop              Bob's laptop              Eve's laptop
   ┌──────────────┐          ┌──────────────┐          ┌──────────────┐
   │ DevSync      │          │ DevSync      │          │ DevSync      │
   │ daemon       │          │ daemon       │          │ daemon       │
   │   ↕          │          │   ↕          │          │   ↕          │
   │ SQLite cache │          │ SQLite cache │          │ SQLite cache │
   └──────┬───────┘          └──────┬───────┘          └──────┬───────┘
          │                         │                         │
          └─────────────┬───────────┴──────────┬──────────────┘
                        │                      │
                        ▼                      ▼
                  ┌──────────┐          ┌──────────────┐
                  │  GitHub  │          │  GitHub API  │
                  │  (repo)  │◄────────►│  PRs, diffs  │
                  └──────────┘          │  commits     │
                                        │  collaborators│
                                        └──────────────┘
```

Each developer runs their own daemon independently. Each daemon pulls from the same GitHub repo. That's the entire architecture. No central server, no WebSocket relay, no accounts.

---

## Install

DevSync requires Node.js 20-23. Node.js 22 LTS is recommended.

```bash
# Install globally
npm install -g devsync

# Or use without installing
npx devsync init
```

Flint ships inside DevSync. The install provides both `devsync` and `flint`;
`devsync init` activates Flint for every detected supported AI agent.

## Setup (30 seconds)

```bash
cd your-project          # any git repo with a GitHub remote
devsync init             # authenticate + configure + patch IDE
devsync                  # daemon + code indexer + dashboards
```

`devsync init` does everything:
1. Detects your GitHub remote
2. Authenticates (tries `gh` CLI first, then GitHub Device Flow, then manual token)
3. Finds your collaborators automatically
4. Patches your AI IDE with the authenticated Streamable HTTP MCP URL
5. Installs persistent daemon and MCP services that start on login
6. Installs Flint skills and reconciles its DevSync MCP integration

## Three Ways to Use It

### 1. Terminal Dashboard (`devsync`)

Run `devsync` with no arguments to open the interactive TUI:

```
⚡ DevSync  web-app  12s ago
 1:Team  2:Conflicts  3:HotZones  4:Decide  5:Context  6:Activity  7:Before
```

7 tabs, switch with number keys or TAB:

| Tab | What It Shows |
|-----|--------------|
| **1: Team** | All open PRs — author, branch, activity score, age. Your conflicts highlighted. |
| **2: Conflicts** | Merge conflicts ranked by severity. Which files overlap, who is involved. |
| **3: Hot Zones** | Directory heatmap — where the team is concentrated right now. |
| **4: Decisions** | Team decisions extracted from PRs and logged via CLI. |
| **5: Context** | AI-generated summary of everything happening on the team. |
| **6: Activity** | Git commit timeline, branch overview, active directories. Works without GitHub. |
| **7: Before** | Pre-flight check — search a file to see who else is touching it before you edit. |

### 2. Web Dashboard (`devsync web`)

Opens `http://localhost:7391` with a full GUI:

| View | What It Shows |
|------|--------------|
| **Team** | Open PRs with activity scores, CI status, approval count |
| **Conflicts** | Detected merge conflicts ranked by severity |
| **Hot Zones** | Directory-level activity heatmap |
| **Decisions** | Team decisions auto-extracted from PR descriptions |
| **Context** | AI-generated team context summary |
| **Activity** | Git commit history, branches, contributor stats |
| **Atlas** | Interactive force graph — files as nodes, PRs and conflicts as colored overlays |
| **Code** | Code intelligence graph — symbols, imports, call chains clustered by directory |

### 3. AI Agent via MCP

Your AI agent (Claude Code, Cursor, Copilot) queries DevSync automatically via MCP tools:

| Tool | What the AI Gets |
|------|-----------------|
| `devsync.context` | Full team summary — who's doing what, conflicts, decisions |
| `devsync.conflicts` | Active conflict alerts with severity and shared files |
| `devsync.who_is_on` | Who has open PRs touching a specific file |
| `devsync.suggestions` | "What should I do before coding on this branch?" |
| `devsync.blast_radius` | Impact analysis — how many files/PRs does a change affect? |
| `devsync.catchup` | What merged while you were away? |
| `devsync.my_context` | Your branch, your PR, your conflicts, your file owners |
| `devsync.status` | Health check, data freshness, rate limits |

`devsync init` auto-patches supported IDEs with the authenticated HTTP endpoint.
See [MCP setup](./MCP_SETUP.md) for Codex and remote deployment.

---

## CLI Commands

```bash
devsync                   # Interactive terminal dashboard
devsync init              # Setup in current repo (auth + IDE patching + service install)
devsync stop              # Stop everything

devsync status            # Daemon health, sync freshness, rate limits
devsync prs               # List all open PRs with activity scores
devsync conflicts         # Show detected conflicts
devsync conflicts --mine  # Only your conflicts
devsync who <file>        # Who is working on this file?
devsync log <title>       # Record a team decision

devsync mcp               # Start authenticated Streamable HTTP MCP service
devsync web               # Start web dashboard only
devsync daemon start      # Start daemon only

flint status              # Show active Flint plugins and agents
flint presets list        # List bundled development presets
```

---

## Code Intelligence

DevSync includes a native code intelligence engine. No LSP, no external tools.

- **Tree-sitter WASM parsing** for 14 languages: TypeScript, JavaScript, Python, Go,
  Rust, Java, Kotlin, C#, Ruby, PHP, Swift, C, C++, and Vue
- **Symbol extraction** — functions, classes, methods, interfaces, types, enums
- **Call graph resolution** with 4-tier confidence scoring
- **Import chain tracking** across the entire codebase
- **Impact analysis** — BFS traversal to find the blast radius of any change
- **Incremental indexing** — only re-parses files that changed (content hashing)
- **File watcher** — re-indexes instantly when you save a file

Local vector embeddings are optional. Install `@huggingface/transformers` to enable semantic
search; BM25 and substring search work without it.

```
$ devsync
✓ Indexed 9,446 symbols, 24,779 edges (14.2s)
```

---

## Conflict Detection

DevSync detects conflicts **before they happen** by cross-referencing:

- Which files each PR touches (from GitHub API)
- Which line ranges overlap (diff hunk analysis)
- Which symbols are affected (code intelligence)

| Severity | What It Means |
|----------|--------------|
| **Critical** | Same lines modified in 2+ PRs, one is approved and about to merge |
| **High** | Multiple shared files with line-range overlap |
| **Medium** | Shared files but no line overlap detected |
| **Low** | Single shared file like `package.json` |

Stale PRs (no activity for 21+ days) are excluded from conflict detection to reduce noise.

---

## Team Decisions

Log architectural decisions so your AI agent and teammates know what was decided:

```bash
devsync log "Use Zod for all input validation" --type architecture
devsync log "No breaking changes to /api/v1" --type constraint
devsync log "Rejected Redux — using Zustand instead" --type rejected-approach
```

DevSync also auto-extracts decisions from PR descriptions that contain headings like `## Decision`, `## Architecture`, or `## Approach`.

Decision types: `architecture` | `rejected-approach` | `constraint` | `process` | `dependency`

---

## GitHub API Rate Limits

DevSync is designed for teams sharing a 5,000 req/hr GitHub budget:

- **GraphQL batching** — 1 query replaces 50+ REST calls
- **Adaptive polling** — 15s when active, 60s when quiet
- **ETag caching** — 304 responses don't count against your limit
- **Token bucket** — max 5 req/sec
- **Circuit breaker** — 3 consecutive failures triggers a 2min pause

A team of 5 developers will use roughly 200-400 requests/hour. You won't hit the limit.

---

## Architecture

```
src/
  auth/
    token.ts              # Token storage (~/.devsync/.env, mode 0o600)
    device-flow.ts        # GitHub OAuth Device Flow (browser-based auth)
  bin/
    devsync.ts            # CLI entry point (commander)
  daemon/
    index.ts              # Background daemon — Unix socket server, sync orchestration
    sync-loop.ts          # GitHub API sync with adaptive polling
    conflict-runner.ts    # Conflict detection pipeline
    context-builder.ts    # AI context generation (micro/standard/full tiers)
  code-intel/
    parser.ts             # Tree-sitter WASM initialization
    extractors/           # Language-specific AST extractors
    resolver.ts           # 4-tier call resolution
    storage.ts            # SQLite symbol/ref storage
    impact.ts             # BFS impact analysis
  dashboard/
    App.tsx               # Ink TUI — 7-tab terminal dashboard
    hooks/useDaemon.ts    # Data fetching from daemon socket
  github/
    client.ts             # Rate-limited, ETag-cached GraphQL + REST client
  git/
    local-activity.ts     # Local git log/branch parsing (no GitHub needed)
  mcp/
    server.ts             # MCP tool registration and per-session server factory
    http-server.ts        # Authenticated Streamable HTTP MCP service
    tools.ts              # MCP tool definitions
    daemon-client.ts      # Unix socket RPC client
  web/
    client/               # React + Tailwind web dashboard (Vite)
    server/               # Express + WebSocket server
  db/
    schema.sql            # SQLite tables (WAL mode)
    queries/              # SQL query modules
  init/
    wizard.ts             # Interactive setup wizard
  decisions/
    writer.ts             # Decision file writer
    reader.ts             # Decision reader with lifecycle filtering
```

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Language | TypeScript 5.x |
| Runtime | Node.js 22+ |
| Database | better-sqlite3 (WAL mode) |
| Code Parsing | web-tree-sitter (WASM) |
| GitHub | Custom GraphQL + REST client |
| MCP | @modelcontextprotocol/sdk |
| Terminal UI | ink (React for terminals) |
| Web UI | React + Tailwind + shadcn/ui |
| Graph Viz | force-graph + 3d-force-graph |
| CLI | commander + ora + chalk |

---

## Requirements

- Node.js 22+
- A git repository with a GitHub remote
- GitHub token (optional — code intelligence and git activity work without it)

## License

MIT
