import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import cli from '../../src/flint/cli.js';
import state from '../../src/flint/state.js';

const {
  runCli,
} = cli;
const {
  loadState,
} = state;

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-cli-mode-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  return home;
}

test('ultra selects native routing and preserves a running strict gateway', async (t) => {
  const home = temporaryHome(t);
  let uninstallOptions;

  const exitCode = await runCli(
    ['mode', 'ultra', '--agent', 'codex', '--home', home],
    {
      gatewayUninstaller: async (options) => {
        uninstallOptions = options;
      },
      output: () => {},
      repositoryRoot: path.resolve('.'),
      userHome: home,
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(uninstallOptions.keepService, true);
  assert.equal(loadState(home).mode, 'ultra');
});

test('technical_strict selects the AST gateway', async (t) => {
  const home = temporaryHome(t);
  let installOptions;

  const exitCode = await runCli(
    ['mode', 'technical_strict', '--agent', 'codex', '--home', home],
    {
      gatewayInstaller: async (options) => {
        installOptions = options;
        return { agents: ['codex'], skipped: [] };
      },
      output: () => {},
      repositoryRoot: path.resolve('.'),
      userHome: home,
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(installOptions.agents[0], 'codex');
  assert.equal(loadState(home).mode, 'technical_strict');
});
