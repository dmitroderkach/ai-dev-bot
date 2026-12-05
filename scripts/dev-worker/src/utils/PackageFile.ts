import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppRuntimeError } from '../errors/AppRuntimeError';

/**
 * A file of the dev worker package (a prompt beside src/ and dist/: scripts/dev-worker in the repository,
 * /opt/dev-worker in the image), looked up from the running file upwards (src/…, dist/lanes/…, dist/cli). `relative`
 * may have directories (e.g. `cli/subagent-history.js`).
 */
export function packageFile(relative: string, from: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(from));
  for (;;) {
    const candidate = join(dir, relative);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new AppRuntimeError(`${relative} not found above ${from}`);
    dir = parent;
  }
}
