'use strict';

const fs = require('fs');
const path = require('path');
const { FlintError } = require('./errors');

const ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const MANIFEST_FILE = 'flint.plugin.json';

function fail(pluginPath, message) {
  throw new FlintError('INVALID_MANIFEST', `${pluginPath}: ${message}`);
}

function assertRecord(value, label, pluginPath) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(pluginPath, `${label} must be an object`);
  }
}

function assertString(value, label, pluginPath) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(pluginPath, `${label} must be a non-empty string`);
  }
}

function stringList(value, label, pluginPath) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail(pluginPath, `${label} must be an array of strings`);
  }
  const normalized = value.map((item) => item.trim());
  if (normalized.some((item) => !ID_PATTERN.test(item))) {
    fail(pluginPath, `${label} contains an invalid plugin id`);
  }
  if (new Set(normalized).size !== normalized.length) {
    fail(pluginPath, `${label} contains duplicate values`);
  }
  return normalized;
}

function capabilityId(value, label, pluginPath) {
  assertString(value, label, pluginPath);
  if (!ID_PATTERN.test(value)) {
    fail(pluginPath, `${label} must use lowercase dot, dash, or alphanumeric segments`);
  }
  return value;
}

function safeSource(pluginRoot, source, pluginPath) {
  assertString(source, 'skill.source', pluginPath);
  if (path.isAbsolute(source)) {
    fail(pluginPath, 'skill.source must be relative to the plugin directory');
  }

  const root = fs.realpathSync(pluginRoot);
  const candidate = path.resolve(pluginRoot, source);
  if (!fs.existsSync(candidate)) {
    fail(pluginPath, `skill source does not exist: ${source}`);
  }

  const resolved = fs.realpathSync(candidate);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail(pluginPath, `skill source escapes the plugin directory: ${source}`);
  }
  if (!fs.statSync(resolved).isDirectory()) {
    fail(pluginPath, `skill source must be a directory: ${source}`);
  }
  return resolved;
}

function normalizeMcpServer(server, pluginPath) {
  assertRecord(server, 'mcp server', pluginPath);
  const id = capabilityId(server.id, 'mcp server id', pluginPath);
  const transport = server.transport;
  if (transport !== 'stdio' && transport !== 'http') {
    fail(pluginPath, `mcp server ${id} has unsupported transport`);
  }

  const env = server.env ?? {};
  assertRecord(env, `mcp server ${id}.env`, pluginPath);
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') {
      fail(pluginPath, `mcp server ${id} has an invalid environment entry`);
    }
  }

  if (transport === 'stdio') {
    assertString(server.command, `mcp server ${id}.command`, pluginPath);
    const args = server.args ?? [];
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      fail(pluginPath, `mcp server ${id}.args must be an array of strings`);
    }
    return { id, transport, command: server.command, args, env };
  }

  assertString(server.url, `mcp server ${id}.url`, pluginPath);
  let parsed;
  try {
    parsed = new URL(server.url);
  } catch {
    fail(pluginPath, `mcp server ${id}.url is invalid`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    fail(pluginPath, `mcp server ${id}.url must use HTTP or HTTPS`);
  }
  return { id, transport, url: parsed.toString(), env };
}

function normalizeSkill(skill, pluginRoot, pluginPath) {
  assertRecord(skill, 'skill', pluginPath);
  const id = capabilityId(skill.id, 'skill id', pluginPath);
  const source = safeSource(pluginRoot, skill.source, pluginPath);
  return { id, source };
}

function loadManifest(pluginRoot) {
  const pluginPath = path.join(pluginRoot, MANIFEST_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
  } catch (error) {
    throw new FlintError(
      'INVALID_MANIFEST',
      `${pluginPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  assertRecord(raw, 'manifest', pluginPath);
  if (raw.schemaVersion !== 1) fail(pluginPath, 'schemaVersion must be 1');
  const id = capabilityId(raw.id, 'plugin id', pluginPath);
  assertString(raw.name, 'name', pluginPath);
  assertString(raw.version, 'version', pluginPath);
  if (!VERSION_PATTERN.test(raw.version)) fail(pluginPath, 'version must be semantic');
  assertString(raw.description, 'description', pluginPath);

  const dependencies = stringList(raw.dependencies, 'dependencies', pluginPath);
  const conflicts = stringList(raw.conflicts, 'conflicts', pluginPath);
  if (dependencies.includes(id) || conflicts.includes(id)) {
    fail(pluginPath, 'a plugin cannot depend on or conflict with itself');
  }

  const capabilities = raw.capabilities ?? {};
  assertRecord(capabilities, 'capabilities', pluginPath);
  const mcpServers = capabilities.mcpServers ?? [];
  const skills = capabilities.skills ?? [];
  if (!Array.isArray(mcpServers) || !Array.isArray(skills)) {
    fail(pluginPath, 'capability collections must be arrays');
  }

  return Object.freeze({
    id,
    name: raw.name.trim(),
    version: raw.version,
    description: raw.description.trim(),
    dependencies,
    conflicts,
    root: fs.realpathSync(pluginRoot),
    manifestPath: pluginPath,
    capabilities: Object.freeze({
      mcpServers: mcpServers.map((server) => normalizeMcpServer(server, pluginPath)),
      skills: skills.map((skill) => normalizeSkill(skill, pluginRoot, pluginPath)),
    }),
  });
}

module.exports = {
  ID_PATTERN,
  MANIFEST_FILE,
  loadManifest,
};
