/**
 * Build of the TypeScript in src/ (docs/DEV_WORKER.md, "Code layout"): every process root is bundled with esbuild into
 * one ESM file under dist/ at the same path (src/lanes/worker/main.ts → dist/lanes/worker/main.js). npm packages stay
 * external: node_modules is installed beside dist/ in the image and on CI, and the integration test fakes swap those packages at
 * load time. The type check is separate (`tsc --noEmit`); esbuild only strips types and applies the legacy decorators
 * of tsconfig.json (experimentalDecorators).
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, 'src');
const DIST = join(HERE, 'dist');
/** The process roots: one composition root per process (lanes) and each command-line entry (cli). */
const ROOTS = [
  { dir: 'lanes', match: (name) => name === 'main.ts' || name === 'handler.ts', depth: 2 },
  { dir: 'cli', match: (name) => name.endsWith('.ts'), depth: 1 },
];
/** The oldest Node that runs the output: CodeBuild's nodejs 22 runtime; the image and CI run 24. */
const NODE_TARGET = 'node22';

function entries() {
  const found = [];
  const walk = (dir, depth, match) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth > 1 && entry.name !== '__tests__')
        walk(path, depth - 1, match);
      else if (entry.isFile() && match(entry.name)) found.push(path);
    }
  };
  for (const root of ROOTS) walk(join(SRC, root.dir), root.depth, root.match);
  return found;
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
const entryPoints = entries();
if (entryPoints.length > 0) {
  await build({
    entryPoints,
    outbase: SRC,
    outdir: DIST,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: NODE_TARGET,
    packages: 'external',
    sourcemap: true,
    tsconfig: join(HERE, 'tsconfig.json'),
    logLevel: 'warning',
  });
}
console.log(`built ${entryPoints.length} entr${entryPoints.length === 1 ? 'y' : 'ies'} into dist/`);
