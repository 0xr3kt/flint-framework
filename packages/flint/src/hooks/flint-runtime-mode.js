#!/usr/bin/env node
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const MODE_PATTERN = /^(?:\$flint|FLINT_RUNTIME_SWITCH)\s+(ultra|lite)(?:\r?\n|$)/i;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;

function runtimeCliEntrypoint() {
  const index = process.argv.indexOf('--runtime-cli');
  if (index >= 0 && process.argv[index + 1]) {
    return path.resolve(process.argv[index + 1]);
  }
  if (process.env.FLINT_CLI_ENTRYPOINT) {
    return path.resolve(process.env.FLINT_CLI_ENTRYPOINT);
  }
  return null;
}

function parseMode(prompt) {
  if (typeof prompt !== 'string') return null;
  return MODE_PATTERN.exec(prompt.trim().replace(/[ \t]+/g, ' '))?.[1]?.toLowerCase() ?? null;
}

function switchMode(mode) {
  const entrypoint = runtimeCliEntrypoint();
  const command = entrypoint ? process.execPath : 'flint';
  const args = entrypoint ? [entrypoint, 'mode', mode] : ['mode', mode];
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: process.env,
    maxBuffer: MAX_OUTPUT_BYTES,
    shell: false,
    timeout: 30_000,
  });

  if (result.error || result.status !== 0) {
    return {
      ok: false,
      text: 'FLINT_MODE_SWITCH_FAILED',
    };
  }
  return {
    ok: true,
    text: (result.stdout || '').trim() || `Mode: ${mode}`,
  };
}

function hookResult(text) {
  return {
    continue: false,
    stopReason: text,
    systemMessage: text,
  };
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES) process.exit(0);
});
process.stdin.on('error', () => process.exit(0));
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(input);
    const mode = parseMode(payload.prompt);
    if (!mode) return;
    const result = switchMode(mode);
    process.stdout.write(JSON.stringify(hookResult(result.text)));
  } catch {
    process.stdout.write(JSON.stringify(hookResult('FLINT_MODE_SWITCH_FAILED')));
  }
});

module.exports = {
  MODE_PATTERN,
  hookResult,
  parseMode,
  runtimeCliEntrypoint,
  switchMode,
};
