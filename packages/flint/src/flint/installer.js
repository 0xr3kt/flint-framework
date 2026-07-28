'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  assertManagedInstructionTarget,
  assertManagedSkillTarget,
  executableExists,
  getAgent,
  mcpAddArgs,
  mcpGetArgs,
  mcpQueryFound,
  mcpRemoveArgs,
  runAgentCommand,
} = require('./agents');
const { FlintError } = require('./errors');
const {
  ensureManagedInstructions,
  removeManagedInstructions,
} = require('./instructions');

function buildInstallPlan(resolution, agentIds, state) {
  const agents = [...new Set(agentIds)].map(getAgent);
  const operations = [];

  for (const agent of agents) {
    const previous = state.installed[agent.id] ?? {
      instructionFiles: [],
      mcpServers: [],
      skills: [],
    };
    const desiredMcp = resolution.capabilities.mcpServers.map(({ capability }) => capability);
    const desiredSkills = resolution.capabilities.skills.map(({ capability }) => capability);
    const wantsFlintInstructions = resolution.plugins.some((plugin) => plugin.id === 'flint.context');
    const instructionTarget = wantsFlintInstructions
      ? assertManagedInstructionTarget(agent)
      : null;
    const desiredMcpIds = new Set(desiredMcp.map((server) => server.id));
    const desiredSkillIds = new Set(desiredSkills.map((skill) => skill.id));

    for (const serverId of previous.mcpServers ?? []) {
      if (!desiredMcpIds.has(serverId)) {
        operations.push({
          type: 'remove-mcp',
          agent,
          capabilityId: serverId,
          args: mcpRemoveArgs(agent, serverId),
        });
      }
    }
    for (const skillId of previous.skills ?? []) {
      if (!desiredSkillIds.has(skillId)) {
        operations.push({
          type: 'remove-skill',
          agent,
          capabilityId: skillId,
          target: assertManagedSkillTarget(agent, skillId),
        });
      }
    }
    for (const file of previous.instructionFiles ?? []) {
      if (file !== instructionTarget) {
        operations.push({
          type: 'remove-instructions',
          agent,
          capabilityId: 'flint',
          target: file,
        });
      }
    }

    for (const server of desiredMcp) {
      operations.push({
        type: 'ensure-mcp',
        agent,
        capabilityId: server.id,
        server,
        getArgs: mcpGetArgs(agent, server.id),
        removeArgs: mcpRemoveArgs(agent, server.id),
        addArgs: mcpAddArgs(agent, server),
        managed: (previous.mcpServers ?? []).includes(server.id),
      });
    }
    for (const skill of desiredSkills) {
      operations.push({
        type: 'ensure-skill',
        agent,
        capabilityId: skill.id,
        source: skill.source,
        target: assertManagedSkillTarget(agent, skill.id),
        managed: (previous.skills ?? []).includes(skill.id),
      });
    }
    if (instructionTarget) {
      operations.push({
        type: 'ensure-instructions',
        agent,
        capabilityId: 'flint',
        target: instructionTarget,
      });
    }
  }

  return {
    plugins: resolution.plugins.map((plugin) => plugin.id),
    agents: agents.map((agent) => agent.id),
    operations,
  };
}

function formatOperation(operation) {
  switch (operation.type) {
    case 'ensure-mcp':
      return `${operation.agent.id}: ensure MCP ${operation.capabilityId}`;
    case 'ensure-skill':
      return `${operation.agent.id}: ensure skill ${operation.capabilityId}`;
    case 'ensure-instructions':
      return `${operation.agent.id}: ensure global Flint instructions`;
    case 'remove-mcp':
      return `${operation.agent.id}: remove managed MCP ${operation.capabilityId}`;
    case 'remove-skill':
      return `${operation.agent.id}: remove managed skill ${operation.capabilityId}`;
    case 'remove-instructions':
      return `${operation.agent.id}: remove global Flint instructions`;
    default:
      return `${operation.agent.id}: ${operation.type} ${operation.capabilityId}`;
  }
}

function assertNoSymlinks(root) {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new FlintError('UNSAFE_PLUGIN_RESOURCE', `Plugin resource contains a symlink: ${current}`);
    }
    if (!stat.isDirectory()) continue;
    for (const entry of fs.readdirSync(current)) pending.push(path.join(current, entry));
  }
}

function resourceDigest(root) {
  const hash = crypto.createHash('sha256');

  function visit(current, relative) {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new FlintError(
        'UNSAFE_PLUGIN_RESOURCE',
        `Plugin resource contains a symlink: ${current}`,
      );
    }
    hash.update(`${stat.isDirectory() ? 'directory' : 'file'}:${relative}\0`);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current).sort()) {
        visit(path.join(current, entry), path.join(relative, entry));
      }
      return;
    }
    hash.update(fs.readFileSync(current));
  }

  visit(root, '');
  return hash.digest('hex');
}

function installSkill(operation, force) {
  assertNoSymlinks(operation.source);
  fs.mkdirSync(path.dirname(operation.target), { recursive: true, mode: 0o700 });
  const targetExists = fs.existsSync(operation.target);

  if (targetExists) {
    if (
      operation.managed
      && !force
      && resourceDigest(operation.source) === resourceDigest(operation.target)
    ) {
      return { owned: true, skipped: true };
    }
    if (!operation.managed && !force) return { owned: false, skipped: true };
  }

  const temp = `${operation.target}.flint-${process.pid}-${crypto.randomUUID()}`;
  fs.cpSync(operation.source, temp, { recursive: true, errorOnExist: true });
  if (!targetExists) {
    fs.renameSync(temp, operation.target);
    return { owned: true, skipped: false };
  }

  const backup = `${operation.target}.flint-backup-${process.pid}-${crypto.randomUUID()}`;
  fs.renameSync(operation.target, backup);
  try {
    fs.renameSync(temp, operation.target);
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true, force: true });
    if (!fs.existsSync(operation.target)) fs.renameSync(backup, operation.target);
    throw error;
  }
  return { owned: true, skipped: false };
}

function removeSkill(operation) {
  if (fs.existsSync(operation.target)) {
    fs.rmSync(operation.target, { recursive: true, force: true });
  }
}

function ensureMcp(operation, force, commandRunner) {
  if (
    operation.server.transport === 'stdio'
    && !executableExists(operation.server.command)
  ) {
    throw new FlintError(
      'MCP_COMMAND_NOT_FOUND',
      `MCP command "${operation.server.command}" required by ${operation.capabilityId} is not available on PATH`,
    );
  }
  const existing = commandRunner(operation.agent, operation.getArgs, { capture: true });
  const configured = mcpQueryFound(operation.agent, existing, operation.capabilityId);
  if (configured && operation.managed && !force) {
    return { owned: true, skipped: true };
  }
  if (configured && !operation.managed && !force) {
    return { owned: false, skipped: true };
  }
  if (configured) {
    const removed = commandRunner(operation.agent, operation.removeArgs, { capture: true });
    if (removed.status !== 0) {
      throw new FlintError(
        'MCP_REMOVE_FAILED',
        `Could not replace ${operation.capabilityId} for ${operation.agent.label}`,
      );
    }
  }
  const added = commandRunner(operation.agent, operation.addArgs, { capture: true });
  if (added.status !== 0) {
    throw new FlintError(
      'MCP_INSTALL_FAILED',
      `Could not install ${operation.capabilityId} for ${operation.agent.label}: ${added.stderr.trim()}`,
    );
  }
  return { owned: true, skipped: false };
}

function removeMcp(operation, commandRunner) {
  const result = commandRunner(operation.agent, operation.args, { capture: true });
  if (result.status !== 0) {
    const missing = commandRunner(operation.agent, mcpGetArgs(operation.agent, operation.capabilityId), {
      capture: true,
    });
    if (mcpQueryFound(operation.agent, missing, operation.capabilityId)) {
      throw new FlintError(
        'MCP_REMOVE_FAILED',
        `Could not remove ${operation.capabilityId} from ${operation.agent.label}`,
      );
    }
  }
}

function applyInstallPlan(plan, state, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const commandRunner = options.commandRunner ?? runAgentCommand;
  const log = options.log ?? (() => {});
  const ownership = Object.fromEntries(
    plan.agents.map((agentId) => [agentId, {
      instructionFiles: new Set(),
      mcpServers: new Set(),
      skills: new Set(),
    }]),
  );

  for (const operation of plan.operations) {
    log(`${dryRun ? 'plan' : 'apply'}: ${formatOperation(operation)}`);
    if (dryRun) continue;

    if (operation.type === 'remove-mcp') {
      removeMcp(operation, commandRunner);
      continue;
    }
    if (operation.type === 'remove-skill') {
      removeSkill(operation);
      continue;
    }
    if (operation.type === 'remove-instructions') {
      removeManagedInstructions(operation.target);
      continue;
    }
    if (operation.type === 'ensure-mcp') {
      const result = ensureMcp(operation, force, commandRunner);
      if (result.owned || operation.managed) {
        ownership[operation.agent.id].mcpServers.add(operation.capabilityId);
      }
      continue;
    }
    if (operation.type === 'ensure-skill') {
      const result = installSkill(operation, force);
      if (result.owned || operation.managed) {
        ownership[operation.agent.id].skills.add(operation.capabilityId);
      }
      continue;
    }
    if (operation.type === 'ensure-instructions') {
      ensureManagedInstructions(operation.target);
      ownership[operation.agent.id].instructionFiles.add(operation.target);
    }
  }

  if (dryRun) return state;
  const installed = { ...state.installed };
  for (const agentId of plan.agents) {
    installed[agentId] = {
      instructionFiles: [...ownership[agentId].instructionFiles].sort(),
      mcpServers: [...ownership[agentId].mcpServers].sort(),
      skills: [...ownership[agentId].skills].sort(),
    };
  }
  return { ...state, installed };
}

module.exports = {
  applyInstallPlan,
  buildInstallPlan,
  formatOperation,
};
