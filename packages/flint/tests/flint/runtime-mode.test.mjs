import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const HOOK = path.resolve('src/hooks/flint-runtime-mode.js');

function temporaryHome(t, mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-runtime-mode-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  fs.writeFileSync(
    path.join(home, 'state.json'),
    `${JSON.stringify({ schemaVersion: 1, mode })}\n`,
    { mode: 0o600 },
  );
  return home;
}

function runHook(home, prompt) {
  const result = spawnSync(process.execPath, [HOOK], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    env: { ...process.env, FLINT_HOME: home },
    input: JSON.stringify({ prompt }),
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
}

test('injects strong per-turn reinforcement in native ultra mode', (t) => {
  const result = runHook(
    temporaryHome(t, 'ultra'),
    'Explain database connection pooling.',
  );

  const context = result.hookSpecificOutput.additionalContext;
  assert.match(context, /FLINT ULTRA ACTIVE/);
  assert.match(context, /minimum sufficient technical prose/);
  assert.match(context, /Default to 1-6 short lines/);
});

test('injects natural concise reinforcement in native lite mode', (t) => {
  const result = runHook(
    temporaryHome(t, 'lite'),
    'Explain database connection pooling.',
  );

  const context = result.hookSpecificOutput.additionalContext;
  assert.match(context, /FLINT LITE ACTIVE/);
  assert.match(context, /full sentences and normal grammar/);
  assert.match(context, /Accuracy outranks compression/);
  assert.match(context, /roughly one-third/);
  assert.match(context, /3-7 substantive sentences/);
  assert.match(context, /never invent exact protocol syntax/);
});

test('does not inject native reinforcement in technical_strict mode', (t) => {
  const result = runHook(
    temporaryHome(t, 'technical_strict'),
    'Explain database connection pooling.',
  );

  assert.equal(result, null);
});
