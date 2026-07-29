#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const MODE_PATTERN = /^(?:\$flint|FLINT_RUNTIME_SWITCH)\s+(technical_strict|ultra|lite)(?:\r?\n|$)/i;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const VALID_RUNTIME_MODES = new Set(['lite', 'ultra', 'technical_strict']);

const LITE_REINFORCEMENT = [
  'FLINT LITE ACTIVE.',
  'Answer with concise, natural technical prose using full sentences and normal grammar.',
  'Accuracy outranks compression.',
  'Lead with the answer or root cause.',
  'Target roughly one-third of the wording a conventional complete technical answer would use while retaining every correctness-changing fact the user needs.',
  'For non-trivial requests, use 3-7 substantive sentences or 4-8 focused bullets; architecture answers may use up to 9 component bullets.',
  'Include concise rationale, a material limitation, or a minimal example only when it changes the decision or prevents misuse.',
  'Distinguish defaults, common behavior, configured behavior, and formal guarantees.',
  'Qualify uncertain or implementation-dependent claims; never invent exact protocol syntax, standards requirements, command behavior, or security guarantees.',
  'Cover every requested dimension once. Omit greetings, framing, repeated conclusions, broad tutorials, exhaustive catalogs, redundant examples, and adjacent topics.',
  'Do not conflate distinct conditions.',
  'Preserve code, commands, paths, errors, warnings, and technical terms exactly.',
  'Never announce the style.',
].join(' ');

const ULTRA_REINFORCEMENT = [
  'FLINT ULTRA ACTIVE.',
  'Generate final answer directly as minimum sufficient technical prose.',
  'Default to 1-6 short lines; use more only when correctness requires it.',
  'Use smallest complete structure: explanation 2-4 sentences; comparison 3-6 bullets; diagnosis or plan at most 6 grouped steps; architecture at most 8 component bullets.',
  'Include code only when requested or required for correctness; cover requested dimensions, not every adjacent possibility.',
  'State each fact once.',
  'Omit greetings, framing, background tutorials, repeated summaries, and optional examples.',
  'For comparisons, give only decisive differences.',
  'Never use a categorical behavior claim unless universally true; include common no-op, fast-path, and mode-dependent exceptions.',
  'For debugging, give root cause and shortest safe fix path.',
  'Preserve every condition or caveat that changes correctness.',
  'Never infer an adjacent guarantee; when a mechanism only reduces failure frequency or load, state that it does not prevent the underlying failure.',
  'Preserve code, commands, paths, errors, warnings, and technical terms exactly.',
].join(' ');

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

function flintHome() {
  return path.resolve(process.env.FLINT_HOME ?? path.join(os.homedir(), '.flint'));
}

function readRuntimeMode(home = flintHome()) {
  const file = path.join(home, 'state.json');
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_INPUT_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return VALID_RUNTIME_MODES.has(parsed?.mode) ? parsed.mode : null;
  } catch {
    return null;
  }
}

function reinforcement(mode) {
  if (mode === 'lite') return LITE_REINFORCEMENT;
  if (mode === 'ultra') return ULTRA_REINFORCEMENT;
  return null;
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

function contextResult(text) {
  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: text,
    },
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
    if (mode) {
      const result = switchMode(mode);
      process.stdout.write(JSON.stringify(hookResult(result.text)));
      return;
    }
    const reminder = reinforcement(readRuntimeMode());
    if (reminder) process.stdout.write(JSON.stringify(contextResult(reminder)));
  } catch {
    process.stdout.write(JSON.stringify(hookResult('FLINT_MODE_SWITCH_FAILED')));
  }
});

module.exports = {
  LITE_REINFORCEMENT,
  MODE_PATTERN,
  ULTRA_REINFORCEMENT,
  contextResult,
  hookResult,
  parseMode,
  readRuntimeMode,
  reinforcement,
  runtimeCliEntrypoint,
  switchMode,
};
