<p align="center">
  <img src="./docs/assets/flint-framework-banner.svg" alt="Flint Framework — AI development environment for coding agents" width="100%" />
</p>

<p align="center">
  <strong>One local-first development environment for AI coding agents.</strong>
</p>

<p align="center">
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-24ebd9?style=flat-square&labelColor=071312"></a>
  <img alt="Node.js 20 to 23" src="https://img.shields.io/badge/Node.js-20–23-24ebd9?style=flat-square&labelColor=071312">
  <img alt="MCP compatible" src="https://img.shields.io/badge/MCP-compatible-24ebd9?style=flat-square&labelColor=071312">
  <img alt="Local first" src="https://img.shields.io/badge/runtime-local--first-24ebd9?style=flat-square&labelColor=071312">
</p>

Flint Framework gives Codex, Claude Code, Gemini, and other AI coding agents a
shared development environment. It combines concise technical communication,
repository intelligence, and optional team context without requiring a hosted
account.

## What ships today

| Capability | Purpose | Status |
|---|---|---|
| **Flint Language** | Produces compact technical responses in Lite or strict AST responses in Ultra | Core |
| **Code Intelligence** | Indexes symbols, imports, calls, impact paths, and tests for agent-ready MCP queries | Core |
| **Team Awareness** | Adds pull requests, conflicts, ownership, decisions, and team activity through GitHub | Optional |

```text
Flint Framework
├── Flint Language
│   ├── Lite  — concise native agent responses
│   └── Ultra — strict gateway-enforced response AST
├── Code Intelligence
│   ├── Tree-sitter repository index
│   ├── hybrid symbol search
│   └── call, impact, and test analysis
└── Team Awareness (optional)
    ├── pull requests and ownership
    ├── conflict and hot-zone detection
    └── shared decisions and activity
```

Flint uses a manifest-driven plugin runtime, detects 30+ coding-agent
environments, and installs only the MCP servers and skills selected by a preset.

## Flint Language

Flint keeps technical answers compact without changing protected code, commands,
paths, or errors.

### Token impact

Ten questions were independently answered by Claude Opus 4.6 in Normal and
Flint Lite modes. Counts use `tiktoken` `o200k_base` over the saved real model
outputs.

| Question | Normal tokens | Flint tokens | Reduced |
|---|---:|---:|---:|
| Why does my React component re-render every time the parent updates? | 163 | 92 | 44% |
| Explain database connection pooling. | 330 | 41 | 88% |
| What's the difference between TCP and UDP? | 104 | 64 | 38% |
| How do I fix a memory leak in a long-running Node.js process? | 253 | 226 | 11% |
| What does the SQL `EXPLAIN` command tell me? | 231 | 151 | 35% |
| How does a hash table handle collisions? | 191 | 102 | 47% |
| Why am I getting CORS errors in my browser console? | 235 | 138 | 41% |
| What's the point of using a debouncer on a search input? | 136 | 50 | 63% |
| How does Git rebase differ from Git merge? | 171 | 93 | 46% |
| When should I use a queue vs. a topic in messaging systems? | 134 | 68 | 49% |
| **Total** | **1,948** | **1,025** | **47%** |

These are output-token counts, not total session usage. `o200k_base` provides a
consistent comparison but only approximates Claude's tokenizer. Results vary by
model, prompt, and agent; short replies may save less.

### Lite versus Ultra

| | Flint Lite | Flint Ultra |
|---|---|---|
| Output | Concise technical prose | Strict JSON response AST |
| Enforcement | Native agent instructions | Model gateway and JSON Schema |
| Structure | Human-readable Markdown | `fact`, `command`, `warning`, and `code` blocks |
| Failure behavior | Best-effort concision | Fails closed with `FLINT_POLICY_REJECTED` |
| Best for | Daily development | Automation and deterministic integrations |

### Lite

Lite is the default mode. It uses native agent instructions to produce concise,
human-readable technical responses.

**Prompt**

```text
Why does this React child re-render?
```

**Output**

```text
Inline object prop creates a new reference on every parent render, so React's
shallow comparison detects a change. Wrap the object in useMemo.
```

### Ultra

Ultra routes responses through the Flint model gateway. It accepts only
`fact`, `command`, `warning`, and `code` blocks. Invalid output fails closed with
`FLINT_POLICY_REJECTED`.

**Output**

```json
{
  "version": 1,
  "blocks": [
    {
      "id": "cause",
      "type": "fact",
      "content": "Inline object prop creates a new reference on every parent render.",
      "metadata": {
        "presentation": "paragraph"
      }
    },
    {
      "id": "fix",
      "type": "command",
      "content": "Wrap the object in `useMemo`.",
      "metadata": {
        "presentation": "paragraph"
      }
    }
  ]
}
```

```bash
flint mode lite
flint mode ultra
flint gateway status
```

Restart active agent sessions after changing modes.

## Code Intelligence

Flint builds a local repository graph and exposes it to agents through MCP.

- Tree-sitter WASM parsing for 14 languages
- symbols, imports, references, inheritance, and call graphs
- BM25 and substring search, with optional local semantic embeddings
- upstream and downstream impact analysis
- affected-test discovery
- incremental indexing for changed files
- local SQLite storage

Supported languages include TypeScript, JavaScript, Python, Go, Rust, Java,
Kotlin, C#, Ruby, PHP, Swift, C, C++, and Vue.

```bash
devsync analyze
devsync mcp
```

## Optional Team Awareness

Add a GitHub token during setup to share repository context across a team:

- open pull requests and changed files
- likely conflicts before merge
- file ownership and active contributors
- hot zones, decisions, and recent activity

Skip the token for a fully local Flint Language and Code Intelligence setup.
Team Awareness does not sit in the critical path of the core framework.

## Install

### From npm

The package is currently published as `devsync` and installs both the `devsync`
and `flint` commands.

```bash
npm install -g devsync
cd your-project
devsync init
```

### From source

```bash
git clone https://github.com/Takezo49/flint-framework.git
cd flint-framework
npm install
npm run build
npm link
```

## Choose a setup

```bash
# Flint Language only
flint setup --preset minimal --agent codex

# Flint Language + Code Intelligence
flint setup --preset intelligence --agent codex

# Everything, including optional Team Awareness
flint setup --preset full --agent codex
```

Use `--agent` more than once to configure multiple supported agents.

```bash
flint setup --preset intelligence \
  --agent codex \
  --agent claude \
  --agent gemini
```

## Useful commands

```bash
flint status                  # Show selected plugins, agents, and mode
flint plugins list            # List bundled capabilities
flint presets list            # List setup presets
flint agents list             # Detect supported coding agents
flint plan --preset full      # Preview installation work

devsync analyze               # Build or update the code index
devsync mcp                   # Start the MCP service
devsync web                   # Start the optional local dashboard
```

## Contributing

Flint Framework is early and open to focused contributions. Good starting
areas:

- language parsers and relationship extraction
- faster indexing and lower-latency MCP queries
- agent adapters and plugin manifests
- Flint Language evaluation and benchmarks
- Team Awareness integrations
- documentation and reproducible test fixtures

```bash
git clone https://github.com/Takezo49/flint-framework.git
cd flint-framework
npm install
npm run build
npm test
```

Before opening a pull request:

1. Keep changes scoped.
2. Add tests for behavior changes.
3. Run `npm run build` and `npm test`.
4. Explain measured performance changes with reproducible inputs.

Use [GitHub Issues](https://github.com/Takezo49/flint-framework/issues) for
bugs, proposals, and contributor discussions.

## Project layout

```text
packages/flint/     Flint Language, gateway, plugins, presets, and agent adapters
src/code-intel/     parsers, indexing, search, graphs, and impact analysis
src/mcp/            MCP transport and agent-facing tools
src/github/         optional GitHub synchronization
src/conflicts/      optional team conflict analysis
src/decisions/      optional shared decision context
```

## License

[MIT](./LICENSE) © 2026 Raja
