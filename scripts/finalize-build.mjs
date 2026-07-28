import { chmodSync } from 'node:fs';
import { resolve } from 'node:path';

if (process.platform !== 'win32') {
  for (const entrypoint of ['devsync.js', 'flint.js']) {
    chmodSync(resolve('dist', 'src', 'bin', entrypoint), 0o755);
  }
}
