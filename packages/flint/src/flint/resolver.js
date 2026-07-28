'use strict';

const { FlintError } = require('./errors');

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stableValue(child)]),
    );
  }
  return value;
}

function sameCapability(left, right) {
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function resolvePlugins(registry, requestedIds) {
  const requested = [...new Set(requestedIds)];
  const visiting = new Set();
  const visited = new Set();
  const ordered = [];

  function visit(id, trail) {
    const plugin = registry.get(id);
    if (!plugin) {
      throw new FlintError(
        'PLUGIN_NOT_FOUND',
        `Plugin ${id} was requested by ${trail.at(-1) ?? 'the user'} but is not installed`,
      );
    }
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new FlintError('DEPENDENCY_CYCLE', `Plugin dependency cycle: ${[...trail, id].join(' -> ')}`);
    }

    visiting.add(id);
    for (const dependency of plugin.dependencies) visit(dependency, [...trail, id]);
    visiting.delete(id);
    visited.add(id);
    ordered.push(plugin);
  }

  for (const id of requested) visit(id, []);
  const selected = new Set(ordered.map((plugin) => plugin.id));

  for (const plugin of ordered) {
    for (const conflict of plugin.conflicts) {
      if (selected.has(conflict)) {
        throw new FlintError(
          'PLUGIN_CONFLICT',
          `Plugin ${plugin.id} conflicts with ${conflict}`,
        );
      }
    }
  }

  const mcpServers = new Map();
  const skills = new Map();
  for (const plugin of ordered) {
    for (const server of plugin.capabilities.mcpServers) {
      const existing = mcpServers.get(server.id);
      if (existing && !sameCapability(existing.capability, server)) {
        throw new FlintError(
          'CAPABILITY_COLLISION',
          `Plugins ${existing.pluginId} and ${plugin.id} define different MCP servers named ${server.id}`,
        );
      }
      if (!existing) mcpServers.set(server.id, { pluginId: plugin.id, capability: server });
    }
    for (const skill of plugin.capabilities.skills) {
      const existing = skills.get(skill.id);
      if (existing && !sameCapability(existing.capability, skill)) {
        throw new FlintError(
          'CAPABILITY_COLLISION',
          `Plugins ${existing.pluginId} and ${plugin.id} define different skills named ${skill.id}`,
        );
      }
      if (!existing) skills.set(skill.id, { pluginId: plugin.id, capability: skill });
    }
  }

  return {
    requested,
    plugins: ordered,
    capabilities: {
      mcpServers: [...mcpServers.values()],
      skills: [...skills.values()],
    },
  };
}

module.exports = { resolvePlugins };
