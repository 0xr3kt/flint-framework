'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FlintError } = require('./errors');
const { DEFAULT_FLINT_MODE, normalizeFlintMode } = require('./modes');

function defaultHome() {
  return process.env.FLINT_HOME
    ? path.resolve(process.env.FLINT_HOME)
    : path.join(os.homedir(), '.flint');
}

function emptyState() {
  return {
    schemaVersion: 1,
    mode: DEFAULT_FLINT_MODE,
    selectedPlugins: [],
    agents: [],
    installed: {},
    updatedAt: null,
  };
}

function statePath(home = defaultHome()) {
  return path.join(home, 'state.json');
}

function ensureSafeDirectory(home) {
  if (fs.existsSync(home) && fs.lstatSync(home).isSymbolicLink()) {
    throw new FlintError('UNSAFE_STATE_PATH', `Flint home cannot be a symlink: ${home}`);
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
}

function loadState(home = defaultHome()) {
  const file = statePath(home);
  if (!fs.existsSync(file)) return emptyState();
  if (fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError('UNSAFE_STATE_PATH', `State file cannot be a symlink: ${file}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new FlintError(
      'INVALID_STATE',
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed.schemaVersion !== 1) {
    throw new FlintError('INVALID_STATE', `${file}: unsupported state schema`);
  }

  return {
    schemaVersion: 1,
    mode: normalizeFlintMode(parsed.mode),
    selectedPlugins: Array.isArray(parsed.selectedPlugins) ? parsed.selectedPlugins : [],
    agents: Array.isArray(parsed.agents) ? parsed.agents : [],
    installed: parsed.installed && typeof parsed.installed === 'object' ? parsed.installed : {},
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
  };
}

function saveState(state, home = defaultHome()) {
  ensureSafeDirectory(home);
  const file = statePath(home);
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError('UNSAFE_STATE_PATH', `State file cannot be a symlink: ${file}`);
  }

  const next = {
    ...state,
    schemaVersion: 1,
    mode: normalizeFlintMode(state.mode),
    selectedPlugins: [...new Set(state.selectedPlugins)].sort(),
    agents: [...new Set(state.agents)].sort(),
    updatedAt: new Date().toISOString(),
  };
  const temp = path.join(home, `.state-${process.pid}-${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  fs.renameSync(temp, file);
  return next;
}

module.exports = {
  defaultHome,
  emptyState,
  loadState,
  saveState,
  statePath,
};
