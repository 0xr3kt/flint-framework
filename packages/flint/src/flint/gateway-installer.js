'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { FlintError } = require('./errors');
const SETTINGS = require('./providers/settings');
const {
  DEFAULT_HOST,
  DEFAULT_PORT,
  defaultGatewayConfig,
  gatewayConfigPath,
  loadGatewayConfig,
} = require('./model-gateway');

const MANAGED_START = '# >>> DevSync Flint model gateway >>>';
const MANAGED_END = '# <<< DevSync Flint model gateway <<<';
const CODEX_PROVIDER_ID = 'openai';
const LEGACY_CODEX_PROVIDER_ID = 'devsync_flint';
const RUNTIME_HOOK_BASENAME = 'flint-runtime-mode.js';

function atomicWrite(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing to replace symlink: ${file}`);
  }
  const temp = path.join(path.dirname(file), `.${path.basename(file)}-${process.pid}-${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temp, content, { encoding: 'utf8', mode, flag: 'wx' });
  fs.renameSync(temp, file);
}

function runtimeHookCommand(script, cliEntrypoint) {
  const quote = (value) => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
  return [
    quote(process.execPath),
    quote(script),
    '--runtime-cli',
    quote(cliEntrypoint),
  ].join(' ');
}

function commandTargetsRuntimeHook(command) {
  if (typeof command !== 'string') return false;
  const tokens = command.match(/"([^"]*)"|'([^']*)'|(\S+)/g) ?? [];
  return tokens.some((token) => {
    const value = token.replace(/^["']|["']$/g, '');
    return path.win32.basename(value) === RUNTIME_HOOK_BASENAME;
  });
}

function removeRuntimeHookEntries(settings) {
  const entries = settings.hooks?.UserPromptSubmit;
  if (!Array.isArray(entries)) return 0;
  let removed = 0;
  settings.hooks.UserPromptSubmit = entries.map((entry) => {
    if (!entry || !Array.isArray(entry.hooks)) return entry;
    const hooks = entry.hooks.filter((hook) => {
      const managed = commandTargetsRuntimeHook(hook?.command);
      if (managed) removed += 1;
      return !managed;
    });
    return { ...entry, hooks };
  }).filter((entry) => !Array.isArray(entry?.hooks) || entry.hooks.length > 0);
  if (settings.hooks.UserPromptSubmit.length === 0) delete settings.hooks.UserPromptSubmit;
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

function ensureCodexRuntimeHook(options = {}) {
  const flintHome = path.resolve(
    options.flintHome ?? process.env.FLINT_HOME ?? path.join(os.homedir(), '.flint'),
  );
  const userHome = path.resolve(options.userHome ?? os.homedir());
  const codexRoot = process.env.CODEX_HOME ?? path.join(userHome, '.codex');
  const hooksFile = path.join(codexRoot, 'hooks.json');
  const hooksDir = path.join(flintHome, 'hooks');
  const source = options.source
    ?? path.resolve(__dirname, '..', 'hooks', RUNTIME_HOOK_BASENAME);
  const target = path.join(hooksDir, RUNTIME_HOOK_BASENAME);
  const cliEntrypoint = path.resolve(
    options.cliEntrypoint ?? path.resolve(__dirname, '..', '..', 'bin', 'flint.js'),
  );

  if (!fs.existsSync(source) || !fs.existsSync(cliEntrypoint)) {
    throw new FlintError(
      'FLINT_RUNTIME_HOOK_MISSING',
      'Flint runtime hook or CLI entrypoint is missing',
    );
  }
  atomicWrite(target, fs.readFileSync(source, 'utf8'), 0o755);

  const settings = SETTINGS.readSettings(hooksFile);
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new FlintError('INVALID_CODEX_HOOKS', `Cannot safely update ${hooksFile}`);
  }
  if (settings.hooks !== undefined && (
    !settings.hooks
    || typeof settings.hooks !== 'object'
    || Array.isArray(settings.hooks)
  )) {
    throw new FlintError('INVALID_CODEX_HOOKS', `${hooksFile}: hooks must be an object`);
  }
  if (
    settings.hooks?.UserPromptSubmit !== undefined
    && !Array.isArray(settings.hooks.UserPromptSubmit)
  ) {
    throw new FlintError(
      'INVALID_CODEX_HOOKS',
      `${hooksFile}: UserPromptSubmit must be an array`,
    );
  }

  removeRuntimeHookEntries(settings);
  SETTINGS.addCommandHook(settings, 'UserPromptSubmit', {
    command: runtimeHookCommand(target, cliEntrypoint),
    marker: RUNTIME_HOOK_BASENAME,
    timeout: 35,
    statusMessage: 'Switching Flint runtime mode',
  });
  SETTINGS.writeSettings(hooksFile, settings);
  return { hooksFile, script: target };
}

function removeCodexRuntimeHook(options = {}) {
  const flintHome = path.resolve(
    options.flintHome ?? process.env.FLINT_HOME ?? path.join(os.homedir(), '.flint'),
  );
  const userHome = path.resolve(options.userHome ?? os.homedir());
  const codexRoot = process.env.CODEX_HOME ?? path.join(userHome, '.codex');
  const hooksFile = path.join(codexRoot, 'hooks.json');
  const script = path.join(flintHome, 'hooks', RUNTIME_HOOK_BASENAME);
  const settings = SETTINGS.readSettings(hooksFile);
  if (settings && removeRuntimeHookEntries(settings) > 0) {
    SETTINGS.writeSettings(hooksFile, settings);
  }
  if (fs.existsSync(script)) {
    if (fs.lstatSync(script).isSymbolicLink()) {
      throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing to remove symlink: ${script}`);
    }
    fs.unlinkSync(script);
  }
  return { hooksFile, script };
}

function removeManagedBlock(text) {
  const start = text.indexOf(MANAGED_START);
  if (start === -1) return text;
  const end = text.indexOf(MANAGED_END, start);
  if (end === -1) {
    throw new FlintError('INVALID_AGENT_CONFIG', 'Incomplete Flint managed block in Codex config');
  }
  const after = end + MANAGED_END.length;
  return `${text.slice(0, start).trimEnd()}\n${text.slice(after).trimStart()}`.trimEnd();
}

function tomlTableRanges(lines) {
  const headers = [];
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (match) headers.push({ name: match[1].trim(), index });
  }
  return headers.map((header, index) => ({
    ...header,
    end: headers[index + 1]?.index ?? lines.length,
  }));
}

function setTomlValue(text, tableName, key, value) {
  const lines = text.split('\n');
  const ranges = tomlTableRanges(lines);
  let start = 0;
  let end = ranges[0]?.index ?? lines.length;
  if (tableName) {
    const table = ranges.find((range) => range.name === tableName);
    if (!table) {
      const separator = lines.length > 0 && lines[lines.length - 1].trim() ? ['', ''] : [];
      lines.push(...separator, `[${tableName}]`, `${key} = ${value}`);
      return lines.join('\n').replace(/\n{3,}/g, '\n\n');
    }
    start = table.index + 1;
    end = table.end;
  }
  const matcher = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  for (let index = start; index < end; index++) {
    if (matcher.test(lines[index])) {
      lines[index] = `${key} = ${value}`;
      return lines.join('\n');
    }
  }
  lines.splice(end, 0, `${key} = ${value}`);
  return lines.join('\n');
}

function getTomlValue(text, tableName, key) {
  const lines = text.split('\n');
  const ranges = tomlTableRanges(lines);
  let start = 0;
  let end = ranges[0]?.index ?? lines.length;
  if (tableName) {
    const table = ranges.find((range) => range.name === tableName);
    if (!table) return null;
    start = table.index + 1;
    end = table.end;
  }
  const matcher = new RegExp(
    `^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(.*?)\\s*(?:#.*)?$`,
  );
  for (let index = start; index < end; index++) {
    const match = lines[index].match(matcher);
    if (match) return match[1];
  }
  return null;
}

function removeTomlValue(text, tableName, key) {
  const lines = text.split('\n');
  const ranges = tomlTableRanges(lines);
  let start = 0;
  let end = ranges[0]?.index ?? lines.length;
  if (tableName) {
    const table = ranges.find((range) => range.name === tableName);
    if (!table) return text;
    start = table.index + 1;
    end = table.end;
  }
  const matcher = new RegExp(
    `^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`,
  );
  for (let index = start; index < end; index++) {
    if (matcher.test(lines[index])) {
      lines.splice(index, 1);
      break;
    }
  }
  return lines.join('\n');
}

function restoreTomlValue(current, backup, tableName, key) {
  const previous = getTomlValue(backup, tableName, key);
  const next = removeTomlValue(current, tableName, key);
  return previous === null ? next : setTomlValue(next, tableName, key, previous);
}

function tomlStringValue(value) {
  if (value === null) return null;
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function patchCodexConfigText(text, gatewayUrl) {
  let next = removeManagedBlock(text);
  const configuredProvider = tomlStringValue(getTomlValue(next, null, 'model_provider'));
  if (
    configuredProvider !== null
    && configuredProvider !== CODEX_PROVIDER_ID
    && configuredProvider !== LEGACY_CODEX_PROVIDER_ID
  ) {
    throw new FlintError(
      'AGENT_CONFIG_CONFLICT',
      `Codex provider ${configuredProvider} is not compatible with Flint gateway routing`,
    );
  }
  next = setTomlValue(next, null, 'model_provider', JSON.stringify(CODEX_PROVIDER_ID));
  next = setTomlValue(
    next,
    null,
    'openai_base_url',
    JSON.stringify(`${gatewayUrl}/openai`),
  );
  next = setTomlValue(next, 'features', 'enable_request_compression', 'false');
  const block = [
    MANAGED_START,
    '# Codex keeps its native provider identity; Flint routes through openai_base_url.',
    MANAGED_END,
  ].join('\n');
  return `${next.trimEnd()}\n\n${block}\n`;
}

function patchClaudeSettings(settings, gatewayUrl) {
  return {
    ...settings,
    env: {
      ...(settings.env ?? {}),
      ANTHROPIC_BASE_URL: `${gatewayUrl}/anthropic`,
    },
  };
}

function patchGeminiSettings(settings) {
  return {
    ...settings,
    security: {
      ...(settings.security ?? {}),
      auth: {
        ...(settings.security?.auth ?? {}),
        selectedType: 'gateway',
      },
    },
  };
}

function setEnvValue(text, key, value) {
  const lines = text ? text.split('\n') : [];
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const rendered = `${key}=${JSON.stringify(value)}`;
  const index = lines.findIndex((line) => matcher.test(line));
  if (index >= 0) lines[index] = rendered;
  else lines.push(rendered);
  return `${lines.filter((line, lineIndex) => line.length > 0 || lineIndex < lines.length - 1).join('\n').trimEnd()}\n`;
}

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new FlintError(
      'INVALID_AGENT_CONFIG',
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function backupOnce(source, target) {
  if (fs.existsSync(target)) {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing gateway backup symlink: ${target}`);
    }
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (fs.existsSync(source)) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  else atomicWrite(target, '', 0o600);
}

function readBackup(file) {
  if (!fs.existsSync(file)) return null;
  if (fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing gateway backup symlink: ${file}`);
  }
  return fs.readFileSync(file, 'utf8');
}

function removeBackup(file) {
  if (!fs.existsSync(file)) return;
  if (fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing gateway backup symlink: ${file}`);
  }
  fs.unlinkSync(file);
}

function writeOrRemove(file, content, removeWhenEmpty = false) {
  if (removeWhenEmpty && content.trim().length === 0) {
    if (!fs.existsSync(file)) return;
    if (fs.lstatSync(file).isSymbolicLink()) {
      throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing to remove symlink: ${file}`);
    }
    fs.unlinkSync(file);
    return;
  }
  atomicWrite(file, content);
}

function parseBackupJson(raw, file) {
  if (raw === null || raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new FlintError(
      'INVALID_AGENT_CONFIG',
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function removeEnvValue(text, key) {
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*(?:\\n|$)`, 'm');
  return text.replace(matcher, '').replace(/\n{3,}/g, '\n\n');
}

function getEnvLine(text, key) {
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*$`, 'm');
  return text.match(matcher)?.[0] ?? null;
}

function restoreEnvValue(current, backup, key) {
  const previous = getEnvLine(backup, key);
  let next = removeEnvValue(current, key).trimEnd();
  if (previous) next = `${next}${next ? '\n' : ''}${previous}`;
  return next ? `${next}\n` : '';
}

function installAgentRouting(agentId, options) {
  const home = options.userHome;
  const gatewayUrl = options.gatewayUrl;
  const backupRoot = path.join(options.flintHome, 'backups', 'gateway');

  if (agentId === 'codex') {
    const root = process.env.CODEX_HOME ?? path.join(home, '.codex');
    const file = path.join(root, 'config.toml');
    backupOnce(file, path.join(backupRoot, 'codex-config.toml'));
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    atomicWrite(file, patchCodexConfigText(current, gatewayUrl));
    return file;
  }

  if (agentId === 'claude') {
    const root = process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
    const file = path.join(root, 'settings.json');
    backupOnce(file, path.join(backupRoot, 'claude-settings.json'));
    atomicWrite(file, `${JSON.stringify(patchClaudeSettings(readJson(file), gatewayUrl), null, 2)}\n`);
    return file;
  }

  if (agentId === 'gemini') {
    const root = process.env.GEMINI_CONFIG_DIR ?? path.join(home, '.gemini');
    const settingsFile = path.join(root, 'settings.json');
    const envFile = path.join(root, '.env');
    backupOnce(settingsFile, path.join(backupRoot, 'gemini-settings.json'));
    backupOnce(envFile, path.join(backupRoot, 'gemini.env'));
    atomicWrite(settingsFile, `${JSON.stringify(patchGeminiSettings(readJson(settingsFile)), null, 2)}\n`);
    const currentEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    atomicWrite(envFile, setEnvValue(currentEnv, 'GOOGLE_GEMINI_BASE_URL', `${gatewayUrl}/google`));
    return settingsFile;
  }

  throw new FlintError('UNSUPPORTED_AGENT', `No gateway adapter for ${agentId}`);
}

function restoreAgentRouting(agentId, options) {
  const home = options.userHome;
  const backupRoot = path.join(options.flintHome, 'backups', 'gateway');

  if (agentId === 'codex') {
    const root = process.env.CODEX_HOME ?? path.join(home, '.codex');
    const file = path.join(root, 'config.toml');
    const backupFile = path.join(backupRoot, 'codex-config.toml');
    const backup = readBackup(backupFile);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const managed = current.includes(MANAGED_START);
    if (backup === null && !managed) return [];

    let next = removeManagedBlock(current);
    next = restoreTomlValue(next, backup ?? '', null, 'model_provider');
    next = restoreTomlValue(next, backup ?? '', null, 'openai_base_url');
    next = restoreTomlValue(
      next,
      backup ?? '',
      'features',
      'enable_request_compression',
    );
    writeOrRemove(file, `${next.trimEnd()}${next.trim() ? '\n' : ''}`, backup === '');
    removeBackup(backupFile);
    return [file];
  }

  if (agentId === 'claude') {
    const root = process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
    const file = path.join(root, 'settings.json');
    const backupFile = path.join(backupRoot, 'claude-settings.json');
    const backupRaw = readBackup(backupFile);
    const current = readJson(file);
    const gatewayValue = current.env?.ANTHROPIC_BASE_URL;
    if (backupRaw === null && gatewayValue !== `${options.gatewayUrl}/anthropic`) return [];

    const backup = parseBackupJson(backupRaw, backupFile);
    const previousEnv = backup.env && typeof backup.env === 'object' ? backup.env : {};
    const next = { ...current };
    const nextEnv = next.env && typeof next.env === 'object' ? { ...next.env } : {};
    if (Object.prototype.hasOwnProperty.call(previousEnv, 'ANTHROPIC_BASE_URL')) {
      nextEnv.ANTHROPIC_BASE_URL = previousEnv.ANTHROPIC_BASE_URL;
    } else {
      delete nextEnv.ANTHROPIC_BASE_URL;
    }
    if (Object.keys(nextEnv).length > 0) next.env = nextEnv;
    else delete next.env;
    const rendered = Object.keys(next).length > 0 ? `${JSON.stringify(next, null, 2)}\n` : '';
    writeOrRemove(file, rendered, backupRaw === '');
    removeBackup(backupFile);
    return [file];
  }

  if (agentId === 'gemini') {
    const root = process.env.GEMINI_CONFIG_DIR ?? path.join(home, '.gemini');
    const settingsFile = path.join(root, 'settings.json');
    const envFile = path.join(root, '.env');
    const settingsBackupFile = path.join(backupRoot, 'gemini-settings.json');
    const envBackupFile = path.join(backupRoot, 'gemini.env');
    const settingsBackupRaw = readBackup(settingsBackupFile);
    const envBackupRaw = readBackup(envBackupFile);
    const currentSettings = readJson(settingsFile);
    const currentEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    const routed = currentSettings.security?.auth?.selectedType === 'gateway'
      || getEnvLine(currentEnv, 'GOOGLE_GEMINI_BASE_URL')?.includes(
        `${options.gatewayUrl}/google`,
      );
    if (settingsBackupRaw === null && envBackupRaw === null && !routed) return [];

    const backupSettings = parseBackupJson(settingsBackupRaw, settingsBackupFile);
    const previousAuth = backupSettings.security?.auth;
    const nextSettings = { ...currentSettings };
    const nextSecurity = nextSettings.security && typeof nextSettings.security === 'object'
      ? { ...nextSettings.security }
      : {};
    const nextAuth = nextSecurity.auth && typeof nextSecurity.auth === 'object'
      ? { ...nextSecurity.auth }
      : {};
    if (previousAuth && Object.prototype.hasOwnProperty.call(previousAuth, 'selectedType')) {
      nextAuth.selectedType = previousAuth.selectedType;
    } else {
      delete nextAuth.selectedType;
    }
    if (Object.keys(nextAuth).length > 0) nextSecurity.auth = nextAuth;
    else delete nextSecurity.auth;
    if (Object.keys(nextSecurity).length > 0) nextSettings.security = nextSecurity;
    else delete nextSettings.security;

    const renderedSettings = Object.keys(nextSettings).length > 0
      ? `${JSON.stringify(nextSettings, null, 2)}\n`
      : '';
    const renderedEnv = restoreEnvValue(currentEnv, envBackupRaw ?? '', 'GOOGLE_GEMINI_BASE_URL');
    writeOrRemove(settingsFile, renderedSettings, settingsBackupRaw === '');
    writeOrRemove(envFile, renderedEnv, envBackupRaw === '');
    removeBackup(settingsBackupFile);
    removeBackup(envBackupFile);
    return [settingsFile, envFile];
  }

  throw new FlintError('UNSUPPORTED_AGENT', `No gateway adapter for ${agentId}`);
}

function writeGatewayConfig(options) {
  const defaults = defaultGatewayConfig();
  const file = gatewayConfigPath(options.flintHome);
  const existing = fs.existsSync(file) ? readJson(file) : {};
  const config = {
    ...defaults,
    ...existing,
    mode: defaults.mode,
    host: DEFAULT_HOST,
    port: options.port ?? existing.port ?? DEFAULT_PORT,
    upstreams: { ...defaults.upstreams, ...(existing.upstreams ?? {}) },
  };
  atomicWrite(file, `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

function systemdQuote(value) {
  return `"${String(value).replace(/([\\"])/g, '\\$1').replace(/\n/g, '\\n')}"`;
}

function installSystemdService(options) {
  const serviceDir = path.join(options.userHome, '.config', 'systemd', 'user');
  const serviceFile = path.join(serviceDir, 'devsync-flint-gateway.service');
  const logFile = path.join(options.flintHome, 'gateway.log');
  const service = `[Unit]\nDescription=DevSync Flint deterministic model gateway\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${systemdQuote(process.execPath)} ${systemdQuote(options.entrypoint)}\nEnvironment=${systemdQuote(`FLINT_HOME=${options.flintHome}`)}\nRestart=on-failure\nRestartSec=2\nStandardOutput=append:${logFile}\nStandardError=append:${logFile}\n\n[Install]\nWantedBy=default.target\n`;
  atomicWrite(serviceFile, service);
  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  const enable = spawnSync('systemctl', ['--user', 'enable', 'devsync-flint-gateway'], { encoding: 'utf8' });
  const restart = spawnSync('systemctl', ['--user', 'restart', 'devsync-flint-gateway'], { encoding: 'utf8' });
  return reload.status === 0 && enable.status === 0 && restart.status === 0;
}

function installLaunchAgent(options) {
  const directory = path.join(options.userHome, 'Library', 'LaunchAgents');
  const file = path.join(directory, 'com.devsync.flint-gateway.plist');
  const logFile = path.join(options.flintHome, 'gateway.log');
  const escapeXml = (value) => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>com.devsync.flint-gateway</string>\n<key>ProgramArguments</key><array><string>${escapeXml(process.execPath)}</string><string>${escapeXml(options.entrypoint)}</string></array>\n<key>EnvironmentVariables</key><dict><key>FLINT_HOME</key><string>${escapeXml(options.flintHome)}</string></dict>\n<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>\n<key>StandardOutPath</key><string>${escapeXml(logFile)}</string>\n<key>StandardErrorPath</key><string>${escapeXml(logFile)}</string>\n</dict></plist>\n`;
  atomicWrite(file, plist);
  spawnSync('launchctl', ['unload', file], { encoding: 'utf8' });
  return spawnSync('launchctl', ['load', file], { encoding: 'utf8' }).status === 0;
}

function startDetached(options) {
  const child = spawn(process.execPath, [options.entrypoint], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, FLINT_HOME: options.flintHome },
  });
  child.unref();
  atomicWrite(path.join(options.flintHome, 'gateway.pid'), `${child.pid}\n`);
}

function installGatewayService(options) {
  if (options.skipService) return false;
  let installed = false;
  if (process.platform === 'linux') installed = installSystemdService(options);
  else if (process.platform === 'darwin') installed = installLaunchAgent(options);
  if (!installed) startDetached(options);
  return installed;
}

function stopDetachedGateway(options) {
  const pidFile = path.join(options.flintHome, 'gateway.pid');
  if (!fs.existsSync(pidFile)) return false;
  if (fs.lstatSync(pidFile).isSymbolicLink()) {
    throw new FlintError('UNSAFE_INSTALL_PATH', `Refusing gateway PID symlink: ${pidFile}`);
  }
  const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  if (!Number.isSafeInteger(pid) || pid < 1) {
    fs.unlinkSync(pidFile);
    return false;
  }

  const command = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
    encoding: 'utf8',
  }).stdout?.trim() ?? '';
  const expected = path.resolve(options.entrypoint);
  if (command && !command.includes(expected) && !command.includes('model-gateway')) {
    throw new FlintError(
      'GATEWAY_PID_MISMATCH',
      `Refusing to stop PID ${pid}; process is not Flint gateway`,
    );
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
  fs.unlinkSync(pidFile);
  return true;
}

function stopGatewayService(options) {
  if (options.skipService) return false;
  let stopped = false;
  if (process.platform === 'linux') {
    const result = spawnSync(
      'systemctl',
      ['--user', 'disable', '--now', 'devsync-flint-gateway'],
      { encoding: 'utf8' },
    );
    stopped = result.status === 0;
  } else if (process.platform === 'darwin') {
    const file = path.join(
      options.userHome,
      'Library',
      'LaunchAgents',
      'com.devsync.flint-gateway.plist',
    );
    if (fs.existsSync(file)) {
      stopped = spawnSync('launchctl', ['unload', file], { encoding: 'utf8' }).status === 0;
    }
  }
  return stopDetachedGateway(options) || stopped;
}

async function gatewayHealth(config, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return false;
  try {
    const response = await fetchImpl(`http://${config.host}:${config.port}/healthz`, {
      signal: AbortSignal.timeout(1000),
    });
    return response.ok && response.headers.get('x-devsync-flint-gateway') === 'active';
  } catch {
    return false;
  }
}

async function waitForGatewayHealth(config, options = {}) {
  const attempts = options.attempts ?? 30;
  const intervalMs = options.intervalMs ?? 100;
  const healthCheck = options.healthCheck ?? gatewayHealth;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await healthCheck(config, options.fetchImpl)) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

function envHasValue(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = text.match(new RegExp(`^\\s*(?:export\\s+)?${escaped}\\s*=\\s*(.+?)\\s*$`, 'm'));
  if (!match) return false;
  return match[1].replace(/^['"]|['"]$/g, '').trim().length > 0;
}

function canRouteGemini(userHome) {
  if (typeof process.env.GEMINI_API_KEY === 'string' && process.env.GEMINI_API_KEY.trim()) return true;
  const root = process.env.GEMINI_CONFIG_DIR ?? path.join(userHome, '.gemini');
  const envFile = path.join(root, '.env');
  return fs.existsSync(envFile) && envHasValue(fs.readFileSync(envFile, 'utf8'), 'GEMINI_API_KEY');
}

async function ensureGatewayInstalled(options = {}) {
  const flintHome = path.resolve(options.flintHome ?? process.env.FLINT_HOME ?? path.join(os.homedir(), '.flint'));
  const userHome = path.resolve(options.userHome ?? os.homedir());
  const requestedAgents = [...new Set(options.agents ?? [])]
    .filter((agent) => ['codex', 'claude', 'gemini'].includes(agent));
  const skipped = [];
  const agents = requestedAgents.filter((agent) => {
    if (agent !== 'gemini' || canRouteGemini(userHome)) return true;
    skipped.push({
      agent,
      reason: 'Gemini gateway routing requires GEMINI_API_KEY; existing OAuth login was preserved',
    });
    return false;
  });
  const config = writeGatewayConfig({ flintHome, port: options.port });
  const gatewayUrl = `http://${config.host}:${config.port}`;
  const entrypoint = options.entrypoint ?? require.resolve('./model-gateway');
  if (agents.includes('codex')) {
    ensureCodexRuntimeHook({
      cliEntrypoint: options.cliEntrypoint,
      flintHome,
      userHome,
    });
  }
  let healthy = false;
  if (!options.skipService) {
    const healthCheck = options.healthCheck ?? gatewayHealth;
    const serviceInstaller = options.serviceInstaller ?? installGatewayService;
    healthy = await healthCheck(config, options.fetchImpl);
    if (!healthy) {
      serviceInstaller({ entrypoint, flintHome, userHome });
      healthy = await waitForGatewayHealth(config, {
        fetchImpl: options.fetchImpl,
        healthCheck,
      });
    }
    if (!healthy) {
      throw new FlintError(
        'GATEWAY_START_FAILED',
        `Flint gateway did not become healthy at ${gatewayUrl}; agent configs were not changed`,
      );
    }
  }
  const files = agents.map((agentId) => installAgentRouting(agentId, {
    flintHome,
    gatewayUrl,
    userHome,
  }));
  return {
    agents,
    config,
    files,
    healthy,
    skipped,
  };
}

async function disableGateway(options = {}) {
  const flintHome = path.resolve(options.flintHome ?? process.env.FLINT_HOME ?? path.join(os.homedir(), '.flint'));
  const userHome = path.resolve(options.userHome ?? os.homedir());
  const config = loadGatewayConfig(flintHome);
  const gatewayUrl = `http://${config.host}:${config.port}`;
  const agents = [...new Set(options.agents ?? ['codex', 'claude', 'gemini'])]
    .filter((agent) => ['codex', 'claude', 'gemini'].includes(agent));
  if (agents.includes('codex')) {
    ensureCodexRuntimeHook({
      cliEntrypoint: options.cliEntrypoint,
      flintHome,
      userHome,
    });
  }
  const files = agents.flatMap((agentId) => restoreAgentRouting(agentId, {
    flintHome,
    gatewayUrl,
    userHome,
  }));
  const stopped = options.keepService
    ? false
    : stopGatewayService({
      entrypoint: options.entrypoint ?? require.resolve('./model-gateway'),
      flintHome,
      skipService: options.skipService,
      userHome,
    });
  return { agents, files, stopped };
}

module.exports = {
  CODEX_PROVIDER_ID,
  MANAGED_END,
  MANAGED_START,
  RUNTIME_HOOK_BASENAME,
  atomicWrite,
  commandTargetsRuntimeHook,
  disableGateway,
  ensureCodexRuntimeHook,
  ensureGatewayInstalled,
  gatewayHealth,
  canRouteGemini,
  envHasValue,
  installAgentRouting,
  patchClaudeSettings,
  patchCodexConfigText,
  patchGeminiSettings,
  removeCodexRuntimeHook,
  removeRuntimeHookEntries,
  removeEnvValue,
  removeTomlValue,
  restoreAgentRouting,
  restoreEnvValue,
  stopGatewayService,
  setEnvValue,
  setTomlValue,
  waitForGatewayHealth,
  writeGatewayConfig,
};
