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

Flint helps AI coding agents say less and understand more. **Flint Language**
cuts response noise. **Code Intelligence** maps your repository. **Team
Awareness** adds optional shared context.

## What ships today

| Capability | Purpose | Status |
|---|---|---|
| **Flint Language** | Produces compact technical responses in Lite or Ultra; offers strict AST enforcement when required | Core |
| **Code Intelligence** | Indexes symbols, imports, calls, impact paths, and tests for agent-ready MCP queries | Core |
| **Team Awareness** | Adds pull requests, conflicts, ownership, decisions, and team activity through GitHub | Optional |

```text
Flint Framework
├── Flint Language
│   ├── Lite  — concise native agent responses
│   ├── Ultra — maximum native response compression
│   └── Technical Strict — fail-closed response AST
├── Code Intelligence
│   ├── Tree-sitter repository index
│   ├── hybrid symbol search
│   └── call, impact, and test analysis
└── Team Awareness (optional)
    ├── pull requests and ownership
    ├── conflict and hot-zone detection
    └── shared decisions and activity
```

Manifest-driven presets install selected MCP servers and skills for Codex,
Claude Code, and Gemini CLI. The broader Flint provider installer supports 30+
coding-agent environments.

## Flint Language

Flint keeps technical answers compact without changing protected code, commands,
paths, or errors.

### Measured token impact

| Benchmark | Normal tokens | Flint tokens | Reduced |
|---|---:|---:|---:|
| Lite: 20-question production stack, GPT-5.6-SOL | 31,980 | 10,389 | 67.5% |
| Ultra: 10 questions, GPT-5.6-SOL | 7,660 | 1,044 | 86% |
| Ultra stress test: 50 questions, GPT-5.6-SOL | 66,598 | 12,189 | 81.7% |

#### Lite: 20-question production benchmark

Twenty technical questions were independently answered by GPT-5.6-SOL in
Normal mode and through the complete installed Lite policy stack. Counts are
provider-reported output tokens.

| Question | Normal tokens | Flint tokens | Reduced |
|---|---:|---:|---:|
| CSS container queries | 561 | 256 | 54% |
| React Suspense data loading | 1,169 | 351 | 70% |
| Swift actor isolation | 1,677 | 467 | 72% |
| Kotlin structured concurrency | 2,002 | 543 | 73% |
| PHP OPcache diagnosis | 2,161 | 648 | 70% |
| MongoDB read/write concern | 1,817 | 545 | 70% |
| Cassandra tombstones | 1,907 | 531 | 72% |
| Raft membership changes | 836 | 306 | 63% |
| API versioning policy | 586 | 364 | 38% |
| DNSSEC guarantees | 675 | 413 | 39% |
| OAuth DPoP | 3,012 | 924 | 69% |
| Kubernetes PodDisruptionBudget | 660 | 228 | 65% |
| Container OOM diagnosis | 1,706 | 751 | 56% |
| Nginx proxy buffering | 1,542 | 463 | 70% |
| Git submodule update | 328 | 100 | 70% |
| GitHub Actions hardening | 745 | 455 | 39% |
| Database restore drill | 2,696 | 1,078 | 60% |
| Feature-flag lifecycle | 2,321 | 827 | 64% |
| Data-retention deletion | 3,017 | 571 | 81% |
| Vector-index consistency | 2,562 | 568 | 78% |
| **Total** | **31,980** | **10,389** | **67.5%** |

Independent grading passed 18 of 20 strict checks with a 9.9/10 average score.

#### Ultra: same 10 question types

These are provider-reported GPT-5.6-SOL output tokens from real responses.

| Question | Normal tokens | Ultra tokens | Reduced |
|---|---:|---:|---:|
| Why does my React component re-render every time the parent updates? | 763 | 53 | 93% |
| Explain database connection pooling. | 1,234 | 42 | 97% |
| What's the difference between TCP and UDP? | 361 | 93 | 74% |
| How do I fix a memory leak in a long-running Node.js process? | 2,093 | 325 | 84% |
| What does the SQL `EXPLAIN` command tell me? | 520 | 96 | 82% |
| How does a hash table handle collisions? | 343 | 88 | 74% |
| Why am I getting CORS errors in my browser console? | 845 | 121 | 86% |
| What's the point of using a debouncer on a search input? | 221 | 46 | 79% |
| How does Git rebase differ from Git merge? | 590 | 68 | 88% |
| When should I use a queue vs. a topic in messaging systems? | 690 | 112 | 84% |
| **Total** | **7,660** | **1,044** | **86%** |

The 50-question stress test covered frontend, backend, databases, distributed
systems, security, infrastructure, testing, incident response, and architecture.
It completed without request failures or retries. Independent grading passed
49 of 50 answers with a 9.92/10 average score; one concise Git comparison
omitted a fast-forward exception.

All figures measure output tokens, not total session usage or billing. Flint
instructions add input context; caching and agent integration determine that
cost. Results vary by model, prompt, and agent.

### Modes

| | Lite | Ultra | Technical Strict |
|---|---|---|---|
| Output | Concise prose | Maximum compressed prose | Rendered response AST |
| Enforcement | Native instructions | Native instructions plus per-turn reinforcement | Model gateway plus JSON Schema |
| Failure behavior | Best effort | Best effort | `FLINT_POLICY_REJECTED` |
| Best for | Daily development | Lowest output-token use | Deterministic integrations |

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

Ultra makes the agent generate the minimum sufficient technical answer directly.
It preserves code, commands, warnings, and correctness-changing caveats.

**Output**

```text
Inline object prop: new reference each render; shallow comparison detects change.
Memoize with `useMemo`.
```

### Technical Strict

Technical Strict routes responses through the Flint model gateway. It accepts
only `fact`, `command`, `warning`, and `code` blocks. Invalid output fails closed
with `FLINT_POLICY_REJECTED`.

```bash
flint mode lite
flint mode ultra
flint mode technical_strict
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

The current release is installed from source; no npm package is published.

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
flint agents install --list   # Show the complete provider matrix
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

<p align="center">
  <img src="./docs/assets/flint-building-banner.svg" alt="The spark is live. The forge is still hot. More Flint tools are coming." width="100%" />
</p>
