'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { FlintError } = require('./errors');

function executableExists(command) {
  const pathValue = process.env.PATH ?? '';
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        // Continue looking through PATH.
      }
    }
  }
  return false;
}

function agentDefinitions() {
  const home = os.homedir();
  const codexRoot = process.env.CODEX_HOME ?? path.join(home, '.codex');
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
  const geminiRoot = process.env.GEMINI_CONFIG_DIR ?? path.join(home, '.gemini');
  return new Map([
    ['codex', {
      id: 'codex',
      label: 'Codex',
      binary: 'codex',
      skillRoot: path.join(codexRoot, 'skills'),
      instructionTarget() {
        const override = path.join(codexRoot, 'AGENTS.override.md');
        return fs.existsSync(override) ? override : path.join(codexRoot, 'AGENTS.md');
      },
    }],
    ['claude', {
      id: 'claude',
      label: 'Claude Code',
      binary: 'claude',
      skillRoot: path.join(claudeRoot, 'skills'),
      instructionTarget: () => path.join(claudeRoot, 'CLAUDE.md'),
    }],
    ['gemini', {
      id: 'gemini',
      label: 'Gemini CLI',
      binary: 'gemini',
      skillRoot: path.join(geminiRoot, 'skills'),
      instructionTarget: () => path.join(geminiRoot, 'GEMINI.md'),
    }],
  ]);
}

function detectAgents() {
  return [...agentDefinitions().values()]
    .filter((agent) => executableExists(agent.binary))
    .map((agent) => agent.id);
}

function getAgent(id) {
  const agent = agentDefinitions().get(id);
  if (!agent) {
    throw new FlintError(
      'UNSUPPORTED_AGENT',
      `Flint does not have a trusted installer adapter for ${id}`,
    );
  }
  return agent;
}

function mcpGetArgs(agent, serverId) {
  if (agent.id === 'gemini') return ['mcp', 'list'];
  return ['mcp', 'get', serverId];
}

function mcpRemoveArgs(agent, serverId) {
  if (agent.id === 'claude') return ['mcp', 'remove', '--scope', 'user', serverId];
  if (agent.id === 'gemini') return ['mcp', 'remove', '--scope', 'user', serverId];
  return ['mcp', 'remove', serverId];
}

function mcpAddArgs(agent, server) {
  if (agent.id === 'codex') {
    if (server.transport === 'http') {
      return ['mcp', 'add', server.id, '--url', server.url];
    }
    const env = Object.entries(server.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
    return ['mcp', 'add', ...env, server.id, '--', server.command, ...server.args];
  }

  if (agent.id === 'gemini') {
    if (server.transport === 'http') {
      return [
        'mcp',
        'add',
        '--scope',
        'user',
        '--transport',
        'http',
        server.id,
        server.url,
      ];
    }
    const env = Object.entries(server.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
    return [
      'mcp',
      'add',
      '--scope',
      'user',
      ...env,
      server.id,
      server.command,
      ...server.args,
    ];
  }

  if (server.transport === 'http') {
    return [
      'mcp',
      'add',
      '--scope',
      'user',
      '--transport',
      'http',
      server.id,
      server.url,
    ];
  }
  const env = Object.entries(server.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  return [
    'mcp',
    'add',
    '--scope',
    'user',
    ...env,
    server.id,
    '--',
    server.command,
    ...server.args,
  ];
}

function mcpQueryFound(agent, result, serverId) {
  if (result.status !== 0) return false;
  if (agent.id !== 'gemini') return true;
  const escaped = serverId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}(\\s|:|$)`, 'm').test(result.stdout);
}

function runAgentCommand(agent, args, options = {}) {
  if (!executableExists(agent.binary)) {
    throw new FlintError(
      'AGENT_NOT_FOUND',
      `${agent.label} is not available on PATH`,
    );
  }
  const result = spawnSync(agent.binary, args, {
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function assertManagedSkillTarget(agent, skillId) {
  const target = path.resolve(agent.skillRoot, skillId);
  const relative = path.relative(path.resolve(agent.skillRoot), target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new FlintError('UNSAFE_INSTALL_PATH', `Unsafe skill destination: ${target}`);
  }
  return target;
}

function assertManagedInstructionTarget(agent) {
  const target = path.resolve(agent.instructionTarget());
  const root = path.resolve(path.dirname(target));
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new FlintError('UNSAFE_INSTALL_PATH', `Unsafe instruction destination: ${target}`);
  }
  return target;
}

module.exports = {
  assertManagedInstructionTarget,
  assertManagedSkillTarget,
  detectAgents,
  executableExists,
  getAgent,
  mcpAddArgs,
  mcpGetArgs,
  mcpQueryFound,
  mcpRemoveArgs,
  runAgentCommand,
};
