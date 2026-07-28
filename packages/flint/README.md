# Flint

Flint is the composable development runtime for DevSync. Install it once,
select the capabilities you need, and apply the same toolset to supported AI
coding agents.

```text
Flint
  -> detects 30+ AI coding agents
  -> resolves plugin dependencies and conflicts
  -> installs selected MCP servers and skills
  -> records exactly what it owns
```

## Current milestone

The runtime supports:

- data-only plugin manifests
- dependency and conflict resolution
- named presets
- atomic local state
- deterministic installation plans
- Codex and Claude Code MCP and skill adapters
- Flint-native distribution across 30+ additional agents
- DevSync runtime, code-intelligence, and team-awareness plugins
- Flint context, commit, review, compression, stats, and Flintcrew capabilities

## Try it

```bash
node bin/flint.js plugins list
node bin/flint.js presets list
node bin/flint.js setup --preset intelligence --agent codex --dry-run
node bin/flint.js setup --preset full --agent codex --agent claude --dry-run
node bin/flint.js agents list
node bin/flint.js agents install --only codex
```

State is stored under `~/.flint/state.json` unless `FLINT_HOME` is set.

## Plugin contract

Each plugin contains a `flint.plugin.json` manifest. A plugin may contribute
MCP servers and skills and may declare dependencies or conflicts. Plugins do
not run arbitrary installation scripts; Flint's trusted adapters own every
configuration change.

See [schemas/flint-plugin.schema.json](schemas/flint-plugin.schema.json).

## Attribution

Required upstream attribution is recorded in [NOTICE](NOTICE) and
[LICENSE](LICENSE). Flint contains no legacy compatibility command or
legacy-named runtime path.
