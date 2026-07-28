'use strict';

const fs = require('fs');
const path = require('path');
const { FlintError } = require('./errors');
const { MANIFEST_FILE, loadManifest } = require('./manifest');

function loadRegistry(pluginsRoot) {
  if (!fs.existsSync(pluginsRoot)) {
    throw new FlintError('PLUGIN_ROOT_MISSING', `Plugin directory not found: ${pluginsRoot}`);
  }

  const manifests = new Map();
  const entries = fs.readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    const pluginRoot = path.join(pluginsRoot, entry.name);
    if (!fs.existsSync(path.join(pluginRoot, MANIFEST_FILE))) continue;
    const manifest = loadManifest(pluginRoot);
    if (manifests.has(manifest.id)) {
      throw new FlintError(
        'DUPLICATE_PLUGIN',
        `Duplicate plugin id ${manifest.id}: ${manifests.get(manifest.id).root} and ${pluginRoot}`,
      );
    }
    manifests.set(manifest.id, manifest);
  }

  return manifests;
}

function loadPresets(presetPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
  } catch (error) {
    throw new FlintError(
      'INVALID_PRESETS',
      `${presetPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed.schemaVersion !== 1 || !parsed.presets || typeof parsed.presets !== 'object') {
    throw new FlintError('INVALID_PRESETS', `${presetPath}: unsupported preset schema`);
  }

  const presets = new Map();
  for (const [id, value] of Object.entries(parsed.presets)) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.plugins)) {
      throw new FlintError('INVALID_PRESETS', `${presetPath}: invalid preset ${id}`);
    }
    if (value.plugins.some((pluginId) => typeof pluginId !== 'string')) {
      throw new FlintError('INVALID_PRESETS', `${presetPath}: invalid plugins in ${id}`);
    }
    presets.set(id, {
      id,
      description: String(value.description ?? ''),
      plugins: [...new Set(value.plugins)],
    });
  }
  return presets;
}

module.exports = { loadPresets, loadRegistry };
