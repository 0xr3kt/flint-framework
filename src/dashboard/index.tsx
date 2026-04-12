import React from 'react';
import { render } from 'ink';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App } from './App.js';

// Suppress React dev warnings (key warnings etc) — they clutter the TUI
for (const method of ['error', 'warn'] as const) {
  const orig = console[method];
  console[method] = (...args: unknown[]) => {
    const msg = String(args[0] ?? '');
    if (msg.includes('Warning:') || msg.includes('key') || msg.includes('unique')) return;
    orig.apply(console, args);
  };
}

function getRepo(): string {
  const configPath = join(process.cwd(), '.devsync', 'config.json');
  if (!existsSync(configPath)) {
    console.error('No .devsync/config.json found. Run `devsync init` first.');
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { repo: string };
  return config.repo;
}

export function startDashboard(): void {
  const repo = getRepo();
  const { unmount, waitUntilExit } = render(<App repo={repo} />, {
    exitOnCtrlC: true,
  });

  void waitUntilExit().then(() => {
    unmount();
    process.exit(0);
  });
}

// Allow running directly
if (process.argv[1]?.endsWith('dashboard/index.js')) {
  startDashboard();
}
