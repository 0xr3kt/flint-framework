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

<p align="center">
  <code>devsync init</code> &rarr; <code>devsync start</code> &rarr; done.
</p>

---

## The Problem

Dev teams using AI agents (Claude Code, Cursor, Copilot) move fast — but they move blind. One person pushes, another doesn't know, conflicts follow. By the time you discover the overlap, both sides have hours of work invested.

**DevSync** gives every developer (and their AI agent) real-time awareness of what the team is doing — without a central server, without changing your workflow.

## How It Works

```
Your Laptop
+--------------------------------------------+
|  AI Agent (Claude Code, Cursor, Zed)       |
|       | stdio (MCP)                        |
|  +----------------------------------+     |
|  |  DevSync Daemon                   |     |
|  |  - Background sync loop          |     |
|  |  - Code intelligence engine      |     |
|  |  - Conflict detection            |     |
|  +---------------+------------------+     |
|                  |                         |
|  Local SQLite    |    GitHub API           |
|  (~/.devsync/)   |    (optional)           |
+--------------------------------------------+
```

- **No central server.** GitHub is the shared backend.
- **Runs locally** as a daemon on each dev's machine.
- **Works without GitHub** — code intelligence runs purely on local files.
- **Add a token** to unlock team features: PR tracking, conflict detection, activity feeds.

## Quick Start

```bash
# In your project directory
cd my-project

# Initialize DevSync
npx devsync init

# Start everything (daemon + code indexer + web dashboard)
npx devsync start
```

That's it. The web dashboard opens at `http://localhost:7391`.

## Web Dashboard

A single-page app with an icon sidebar — no page navigation, just click and explore.

| View | What It Shows |
|------|--------------|
| **Team** | Open PRs with activity scores, CI status, approval count |
| **Conflicts** | Detected merge conflicts ranked by severity (critical/high/medium/low) |
| **Hot Zones** | Directory-level activity heatmap — where the team is concentrated |
| **Decisions** | Team decisions auto-extracted from PR descriptions |
| **Context** | AI-generated team context summary (micro/standard/full tiers) |
| **Atlas** | Interactive 2D/3D force graph of file relationships and conflicts |
| **Code** | Code intelligence graph — symbols, call chains, imports, clustered by directory |

## Code Intelligence

DevSync includes a **native code intelligence engine** — no external tools needed.

- **Tree-sitter WASM parsing** for TypeScript, JavaScript, Python, and 15+ languages
- **Symbol extraction**: functions, classes, methods, interfaces, types, enums, properties
- **Call graph resolution** with 4-tier confidence scoring
- **Import chain tracking** across the entire codebase
- **Impact analysis** — BFS traversal to find blast radius of any symbol
- **Incremental indexing** via content hashing (only re-parses changed files)

```
$ devsync start
✔ Indexed 9,446 symbols, 24,779 edges (14.2s)
```

## Conflict Detection

DevSync detects conflicts **before they happen** by cross-referencing:

- Which files each PR touches (from GitHub API)
- Which line ranges overlap (diff hunk analysis)
- Which symbols are affected (code intelligence fusion)

Severity levels:

| Level | Meaning |
|-------|---------|
| **Critical** | Same lines modified in 2+ PRs, one is approved and about to merge |
| **High** | Multiple shared files with line-range overlap |
| **Medium** | Shared files but no line overlap detected |
| **Low** | Single shared file (e.g., `package.json`) |

## CLI Commands

```bash
devsync init              # Initialize in current repo
devsync start             # Start daemon + indexer + web dashboard
devsync stop              # Stop everything

devsync status            # Daemon health check
devsync prs               # List open PRs
devsync conflicts         # Show detected conflicts
devsync conflicts --mine  # Only conflicts involving your branch
devsync who <file>        # Who is working on this file?
devsync log <title>       # Record a team decision

devsync mcp               # Start MCP server (for AI IDE integration)
devsync web               # Start web dashboard only
devsync daemon start      # Start daemon only
```

## MCP Integration

DevSync is an **MCP server** — AI agents can query team state directly.

| Tool | What It Does |
|------|-------------|
| `devsync_context` | Team context summary (micro/standard/full) |
| `devsync_conflicts` | Unacknowledged conflict alerts |
| `devsync_who_is_on` | Who is touching a specific file |
| `devsync_suggestions` | Pre-flight check before coding |
| `devsync_log_decision` | Persist a team decision |
| `devsync_decisions` | Read active team decisions |
| `devsync_status` | Health check, data age, rate limits |

`devsync init` auto-patches your Claude Code / Cursor / VS Code MCP config.

## Architecture

```
src/
  bin/devsync.ts          # CLI entry point (commander)
  daemon/                 # Background daemon (Unix socket server)
    index.ts              # Socket server, message routing, sync orchestration
    sync-loop.ts          # GitHub API sync with adaptive polling
    conflict-runner.ts    # Conflict detection pipeline
    context-builder.ts    # AI context generation (tiered)
  code-intel/             # Code intelligence engine
    parser.ts             # Tree-sitter WASM initialization
    extractors/           # Language-specific AST extractors (TS, Python)
    resolver.ts           # 4-tier call resolution
    storage.ts            # SQLite symbol/ref storage
    impact.ts             # BFS impact analysis
  github/                 # GitHub API client (GraphQL + REST)
    client.ts             # Rate-limited, ETag-cached API client
  mcp/                    # MCP server (stdio transport)
  web/
    client/               # React + Tailwind dashboard (Vite)
    server/               # Express + WebSocket server
  db/                     # SQLite schema, migrations, query modules
  init/                   # Interactive setup wizard
  decisions/              # Team decision read/write
```

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Language | TypeScript 5.x |
| Runtime | Node.js 22+ |
| Database | better-sqlite3 (WAL mode) |
| Code Parsing | web-tree-sitter (WASM) |
| GitHub | Custom GraphQL + REST client |
| MCP | @modelcontextprotocol/sdk |
| Web UI | React + Tailwind + shadcn/ui |
| Graph Viz | force-graph + 3d-force-graph |
| CLI | commander + ora + chalk |
| Testing | Vitest |

## GitHub API Rate Limits

DevSync is designed for teams that share a 5,000 req/hr GitHub budget:

- **GraphQL batching** — 1 query fetches what would take 50+ REST calls
- **Adaptive polling** — 2min when active, 15min when quiet
- **ETag caching** — 304 responses are free
- **Token bucket** — max 5 req/sec
- **Circuit breaker** — 3 failures triggers 2min pause

## Requirements

- Node.js 22+
- Git repository with a GitHub remote
- GitHub token (optional — only needed for team features)

## License

MIT
