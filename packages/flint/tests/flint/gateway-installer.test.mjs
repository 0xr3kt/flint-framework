import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import gatewayInstaller from '../../src/flint/gateway-installer.js';

const {
  ensureGatewayInstalled,
} = gatewayInstaller;

function temporaryHomes(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-gateway-installer-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return {
    flintHome: path.join(root, 'flint'),
    userHome: path.join(root, 'user'),
  };
}

test('reuses a healthy gateway without restarting its service', async (t) => {
  const homes = temporaryHomes(t);
  let installCalls = 0;

  const result = await ensureGatewayInstalled({
    agents: [],
    ...homes,
    healthCheck: async () => true,
    serviceInstaller: () => {
      installCalls += 1;
    },
  });

  assert.equal(result.healthy, true);
  assert.equal(installCalls, 0);
});

test('starts the gateway service only when health check fails', async (t) => {
  const homes = temporaryHomes(t);
  let healthChecks = 0;
  let installCalls = 0;

  const result = await ensureGatewayInstalled({
    agents: [],
    ...homes,
    healthCheck: async () => {
      healthChecks += 1;
      return healthChecks > 1;
    },
    serviceInstaller: () => {
      installCalls += 1;
    },
  });

  assert.equal(result.healthy, true);
  assert.equal(installCalls, 1);
  assert.equal(healthChecks, 2);
});
