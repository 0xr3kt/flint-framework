import { createRequire } from 'node:module';

interface FlintCliRuntime {
  output?: (text: string) => void;
  errorOutput?: (text: string) => void;
}

type FlintCli = (
  argv: string[],
  runtime?: FlintCliRuntime,
) => Promise<number>;

export interface FlintSetupOptions {
  agents?: string[];
  runCli?: FlintCli;
}

const require = createRequire(import.meta.url);

function loadFlintCli(): FlintCli {
  const module = require('devsync-flint/src/flint/cli.js') as {
    runCli?: FlintCli;
  };
  if (typeof module.runCli !== 'function') {
    throw new Error('The bundled Flint runtime is invalid: runCli is missing');
  }
  return module.runCli;
}

export async function runBundledFlint(
  argv: string[],
  runtime?: FlintCliRuntime,
): Promise<number> {
  return loadFlintCli()(argv, runtime);
}

export async function ensureBundledFlint(
  options: FlintSetupOptions = {},
): Promise<void> {
  const errors: string[] = [];
  const args = ['setup', '--preset', 'full'];
  for (const agent of [...new Set(options.agents ?? [])]) {
    args.push('--agent', agent);
  }

  const runCli = options.runCli ?? loadFlintCli();
  const exitCode = await runCli(args, {
    output: () => {},
    errorOutput: (text) => errors.push(text.trim()),
  });

  if (exitCode !== 0) {
    const detail = errors.filter(Boolean).join(' ');
    throw new Error(
      detail || `Bundled Flint setup failed with exit code ${exitCode}`,
    );
  }
}
