'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const { detectAgents } = require('./agents');
const { FlintError } = require('./errors');
const { applyInstallPlan, buildInstallPlan, formatOperation } = require('./installer');
const {
  disableGateway,
  ensureCodexRuntimeHook,
  ensureGatewayInstalled,
  gatewayHealth,
  removeCodexRuntimeHook,
} = require('./gateway-installer');
const { loadGatewayConfig, startModelGateway } = require('./model-gateway');
const { FLINT_MODES, normalizeFlintMode } = require('./modes');
const { loadPresets, loadRegistry } = require('./registry');
const { resolvePlugins } = require('./resolver');
const { defaultHome, loadState, saveState } = require('./state');

function usage() {
  return `Flint - composable development runtime

Usage:
  flint plugins list
  flint plugins enable <plugin>
  flint plugins disable <plugin>
  flint presets list
  flint agents list
  flint agents install [provider options]
  flint agents uninstall
  flint setup --preset <name> [--agent codex] [--agent claude] [--agent gemini] [--dry-run]
  flint plan [--preset <name>] [--agent <name>]
  flint apply [--dry-run] [--force]
  flint status
  flint mode ultra [--agent <name>] [--dry-run]
  flint mode lite [--agent <name>] [--dry-run]
  flint mode technical_strict [--agent <name>] [--dry-run]
  flint gateway status
  flint gateway serve

Options:
  --agent <name>   Target agent; repeat for multiple agents
  --preset <name>  Use a bundled plugin preset
  --home <path>    Override Flint state directory
  --dry-run        Validate and print without changing agent configuration
  --force          Replace existing matching MCP/skill registrations
`;
}

function runProviderInstaller(argv, repositoryRoot, runtime) {
  const action = argv[1];
  let args;
  if (action === 'list') args = ['--list', ...argv.slice(2)];
  else if (action === 'install') args = argv.slice(2);
  else if (action === 'uninstall') args = ['--uninstall', ...argv.slice(2)];
  else {
    throw new FlintError(
      'INVALID_COMMAND',
      'Use "flint agents list", "flint agents install", or "flint agents uninstall".',
    );
  }

  const runner = runtime.providerRunner ?? ((script, scriptArgs) => spawnSync(
    process.execPath,
    [script, ...scriptArgs],
    { stdio: 'inherit' },
  ));
  const result = runner(
    path.join(repositoryRoot, 'src', 'flint', 'provider-installer.js'),
    args,
  );
  return Number.isInteger(result.status) ? result.status : 1;
}

function parseOptions(args) {
  const options = {
    agents: [],
    preset: null,
    home: defaultHome(),
    dryRun: false,
    force: false,
    positional: [],
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--agent') {
      const value = args[++index];
      if (!value) throw new FlintError('INVALID_ARGUMENT', '--agent requires a value');
      options.agents.push(value);
    } else if (arg === '--preset') {
      options.preset = args[++index];
      if (!options.preset) throw new FlintError('INVALID_ARGUMENT', '--preset requires a value');
    } else if (arg === '--home') {
      const value = args[++index];
      if (!value) throw new FlintError('INVALID_ARGUMENT', '--home requires a value');
      options.home = path.resolve(value);
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('-')) {
      throw new FlintError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    } else {
      options.positional.push(arg);
    }
  }
  return options;
}

function createContext(repositoryRoot, home) {
  return {
    repositoryRoot,
    home,
    registry: loadRegistry(path.join(repositoryRoot, 'plugins')),
    presets: loadPresets(path.join(repositoryRoot, 'presets', 'flint.presets.json')),
    state: loadState(home),
  };
}

function selectedFor(options, context) {
  if (!options.preset) return context.state.selectedPlugins;
  const preset = context.presets.get(options.preset);
  if (!preset) throw new FlintError('PRESET_NOT_FOUND', `Unknown preset: ${options.preset}`);
  return preset.plugins;
}

function agentsFor(options, context) {
  if (options.agents.length > 0) return [...new Set(options.agents)];
  return [...new Set([...context.state.agents, ...detectAgents()])];
}

function printPlan(plan, output) {
  output(`Plugins: ${plan.plugins.join(', ') || 'none'}\n`);
  output(`Agents: ${plan.agents.join(', ') || 'none'}\n`);
  for (const operation of plan.operations) output(`- ${formatOperation(operation)}\n`);
}

function buildCurrentPlan(options, context) {
  const selected = selectedFor(options, context);
  const agents = agentsFor(options, context);
  if (agents.length === 0) {
    throw new FlintError(
      'NO_AGENTS',
      'No supported agent detected. Pass --agent codex, --agent claude, or --agent gemini.',
    );
  }
  const resolution = resolvePlugins(context.registry, selected);
  return {
    selected,
    agents,
    resolution,
    plan: buildInstallPlan(resolution, agents, context.state),
  };
}

function reconcileRuntimeHooks(current, options, runtime) {
  if (!current.agents.includes('codex')) return;
  const enabled = current.resolution.plugins.some((plugin) => plugin.id === 'flint.context');
  const action = enabled
    ? (runtime.runtimeHookInstaller ?? ensureCodexRuntimeHook)
    : (runtime.runtimeHookUninstaller ?? removeCodexRuntimeHook);
  action({
    flintHome: options.home,
    userHome: runtime.userHome,
  });
}

async function runCli(argv, runtime = {}) {
  const output = runtime.output ?? ((text) => process.stdout.write(text));
  const errorOutput = runtime.errorOutput ?? ((text) => process.stderr.write(text));
  const repositoryRoot = runtime.repositoryRoot ?? path.resolve(__dirname, '..', '..');

  try {
    if (argv[0] === 'agents') {
      return runProviderInstaller(argv, repositoryRoot, runtime);
    }

    const options = parseOptions(argv);
    if (options.help || options.positional.length === 0) {
      output(usage());
      return 0;
    }

    const [group, action, id] = options.positional;

    if (group === 'gateway' && action === 'serve') {
      const { server, config } = await startModelGateway({ home: options.home });
      output(`Flint gateway listening on http://${config.host}:${config.port}\n`);
      await new Promise((resolve, reject) => {
        server.once('close', resolve);
        server.once('error', reject);
      });
      return 0;
    }

    if (group === 'gateway' && action === 'status') {
      const config = loadGatewayConfig(options.home);
      const healthy = await gatewayHealth(config);
      output(`Gateway: ${healthy ? 'active' : 'inactive'}\n`);
      output(`Mode: ${config.mode}\n`);
      output(`Endpoint: http://${config.host}:${config.port}\n`);
      return healthy ? 0 : 1;
    }

    const context = createContext(repositoryRoot, options.home);

    if (group === 'mode') {
      if (!action) {
        throw new FlintError(
          'INVALID_ARGUMENT',
          'mode requires lite, ultra, or technical_strict',
        );
      }
      const mode = normalizeFlintMode(action);
      const knownAgents = agentsFor(options, context);
      const agents = knownAgents.length > 0
        ? knownAgents
        : ['codex', 'claude', 'gemini'];
      if (mode === FLINT_MODES.TECHNICAL_STRICT && agents.length === 0) {
        throw new FlintError(
          'NO_AGENTS',
          'No supported agent detected. Pass --agent codex, --agent claude, or --agent gemini.',
        );
      }
      output(`Mode: ${mode}\n`);
      output(`Agents: ${agents.join(', ') || 'none'}\n`);
      if (options.dryRun) return 0;

      if (mode === FLINT_MODES.TECHNICAL_STRICT) {
        const installGateway = runtime.gatewayInstaller ?? ensureGatewayInstalled;
        const result = await installGateway({
          agents,
          flintHome: options.home,
          userHome: runtime.userHome,
        });
        const nextAgents = [...new Set([...context.state.agents, ...result.agents])];
        saveState({ ...context.state, agents: nextAgents, mode }, options.home);
        for (const item of result.skipped ?? []) {
          output(`Skipped ${item.agent}: ${item.reason}\n`);
        }
        output('Technical strict mode active. Restart agent sessions to use AST routing.\n');
        return 0;
      }

      const uninstallGateway = runtime.gatewayUninstaller ?? disableGateway;
      await uninstallGateway({
        agents,
        flintHome: options.home,
        keepService: true,
        userHome: runtime.userHome,
      });
      saveState({ ...context.state, mode }, options.home);
      if (mode === FLINT_MODES.ULTRA) {
        output('Ultra mode active. Native compressed generation applies after restarting gateway-routed sessions.\n');
      } else {
        output('Lite mode active. Native routing applies after restarting gateway-routed sessions.\n');
      }
      return 0;
    }

    if (group === 'plugins' && action === 'list') {
      for (const plugin of context.registry.values()) {
        const selected = context.state.selectedPlugins.includes(plugin.id) ? '*' : ' ';
        output(`${selected} ${plugin.id.padEnd(30)} ${plugin.description}\n`);
      }
      return 0;
    }

    if (group === 'plugins' && action === 'enable') {
      if (!id) throw new FlintError('INVALID_ARGUMENT', 'plugins enable requires a plugin id');
      resolvePlugins(context.registry, [...context.state.selectedPlugins, id]);
      const next = saveState({
        ...context.state,
        selectedPlugins: [...context.state.selectedPlugins, id],
      }, options.home);
      output(`Enabled ${id}. Run "flint apply" to install it.\n`);
      context.state = next;
      return 0;
    }

    if (group === 'plugins' && action === 'disable') {
      if (!id) throw new FlintError('INVALID_ARGUMENT', 'plugins disable requires a plugin id');
      const next = saveState({
        ...context.state,
        selectedPlugins: context.state.selectedPlugins.filter((pluginId) => pluginId !== id),
      }, options.home);
      output(`Disabled ${id}. Run "flint apply" to reconcile installed capabilities.\n`);
      context.state = next;
      return 0;
    }

    if (group === 'presets' && action === 'list') {
      for (const preset of context.presets.values()) {
        output(`${preset.id.padEnd(16)} ${preset.description}\n`);
      }
      return 0;
    }

    if (group === 'status') {
      const resolution = resolvePlugins(context.registry, context.state.selectedPlugins);
      output(`Selected: ${context.state.selectedPlugins.join(', ') || 'none'}\n`);
      output(`Resolved: ${resolution.plugins.map((plugin) => plugin.id).join(', ') || 'none'}\n`);
      output(`Agents: ${context.state.agents.join(', ') || 'none'}\n`);
      output(`Mode: ${context.state.mode}\n`);
      output(`Updated: ${context.state.updatedAt ?? 'never'}\n`);
      return 0;
    }

    if (group === 'plan') {
      const current = buildCurrentPlan(options, context);
      printPlan(current.plan, output);
      return 0;
    }

    if (group === 'setup') {
      if (!options.preset) {
        throw new FlintError('INVALID_ARGUMENT', 'setup requires --preset <name>');
      }
      const current = buildCurrentPlan(options, context);
      printPlan(current.plan, output);
      if (options.dryRun) return 0;
      let next = {
        ...context.state,
        selectedPlugins: current.selected,
        agents: current.agents,
      };
      next = applyInstallPlan(current.plan, next, {
        force: options.force,
        log: (line) => output(`${line}\n`),
      });
      reconcileRuntimeHooks(current, options, runtime);
      saveState(next, options.home);
      output('Flint setup complete.\n');
      return 0;
    }

    if (group === 'apply') {
      const current = buildCurrentPlan(options, context);
      printPlan(current.plan, output);
      const next = applyInstallPlan(current.plan, {
        ...context.state,
        agents: current.agents,
      }, {
        dryRun: options.dryRun,
        force: options.force,
        log: (line) => output(`${line}\n`),
      });
      if (!options.dryRun) {
        reconcileRuntimeHooks(current, options, runtime);
        saveState(next, options.home);
      }
      return 0;
    }

    throw new FlintError('INVALID_COMMAND', `Unknown command: ${options.positional.join(' ')}`);
  } catch (error) {
    if (error instanceof FlintError) {
      errorOutput(`flint: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

module.exports = {
  createContext,
  parseOptions,
  reconcileRuntimeHooks,
  runCli,
  usage,
};
