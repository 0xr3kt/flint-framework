import { describe, expect, it, vi } from 'vitest';
import { ensureBundledFlint } from '../runtime.js';

describe('bundled Flint runtime', () => {
  it('installs the full preset for every requested agent', async () => {
    const runCli = vi.fn(async () => 0);

    await ensureBundledFlint({
      agents: ['codex', 'claude', 'codex'],
      runCli,
    });

    expect(runCli).toHaveBeenCalledOnce();
    expect(runCli.mock.calls[0]?.[0]).toEqual([
      'setup',
      '--preset',
      'full',
      '--agent',
      'codex',
      '--agent',
      'claude',
    ]);
  });

  it('lets Flint detect installed agents when none are specified', async () => {
    const runCli = vi.fn(async () => 0);

    await ensureBundledFlint({ runCli });

    expect(runCli.mock.calls[0]?.[0]).toEqual([
      'setup',
      '--preset',
      'full',
    ]);
  });

  it('surfaces Flint setup failures', async () => {
    const runCli = vi.fn(async (_args, runtime) => {
      runtime?.errorOutput?.('flint: no supported agent detected\n');
      return 2;
    });

    await expect(ensureBundledFlint({ runCli })).rejects.toThrow(
      'no supported agent detected',
    );
  });
});
