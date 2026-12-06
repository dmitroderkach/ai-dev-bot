import { fileURLToPath } from 'node:url';
import boundaries from 'eslint-plugin-boundaries';

/**
 * The layers of the dev worker (scripts/dev-worker/src, CLAUDE.md "Dev worker code"): dependencies point down only.
 *
 *   core/ → clients/ → services/ → commands/ → lanes/worker/, lanes/fast-lane/, cli/
 *
 * Each layer may import any layer left of it. utils/, constants/, types/, errors/ and i18n/ are shared: every layer
 * may import them, and they import only each other. The two lanes never import each other. The DI decorators
 * (di/decorators, di/metadata, di/types) are usable from all; the container and its bindings only from a composition
 * root (lanes/<lane>/{container,handler,main}.ts, cli/*) and test-utils (the test container). test-utils only from
 * tests. Tests (__tests__/) follow the layer of the folder they test.
 *
 * Enforced by eslint-plugin-boundaries (rule boundaries/dependencies); eslint/dev-worker-layers.test.js proves that an
 * upward import, a lane importing the other lane and the container outside a root fail.
 */

const SRC = 'scripts/dev-worker/src';
const ROOT_PATH = fileURLToPath(new URL('..', import.meta.url));

const LAYERS = {
  core: [],
  clients: ['core'],
  services: ['core', 'clients'],
  commands: ['core', 'clients', 'services'],
  lane: ['core', 'clients', 'services', 'commands'],
  cli: ['core', 'clients', 'services', 'commands'],
  // The container's bindings wire the layers below the lanes
  di: ['core', 'clients', 'services', 'commands'],
};

/**
 * Known violations, to be moved by item 2 of the final queue to 1.0.0 (utils split by domain and the two layer
 * violations; plans/2026-12-05T00-05-dev-worker-refactor-entities-and-di.md). TEMPORARY: each entry is removed with
 * the move, never extended; a new violation is fixed, not listed here.
 */
const TEMPORARY_EXCEPTIONS = [
  {
    // FastLaneCommands (commands) uses the fast lane's session and hand-over: item 2 moves them below commands
    from: [
      `${SRC}/commands/FastLaneCommands.ts`,
      `${SRC}/commands/__tests__/FastLaneCommands.test.ts`,
      `${SRC}/commands/__tests__/__mocks__/FastLaneCommands.mock.ts`,
    ],
    to: [`${SRC}/lanes/fast-lane/FastLaneSession.ts`, `${SRC}/lanes/fast-lane/HandOverService.ts`],
  },
  {
    // TelegramChatNotifier (core) sends through TelegramClient (clients): item 2 moves it to services
    from: [`${SRC}/core/TelegramChatNotifier.ts`],
    to: [`${SRC}/clients/TelegramClient.ts`],
  },
  {
    // runCli (utils, shared) builds the CLI boundary from the logger and the container: item 2 moves it to cli/
    from: [`${SRC}/utils/runCli.ts`],
    to: [`${SRC}/core/LoggerFactory.ts`, `${SRC}/di/container.ts`],
  },
  {
    // ScrubSecrets (utils, shared) reads the Environment type of core/Config: item 2 (utils split by domain)
    from: [`${SRC}/utils/ScrubSecrets.ts`],
    to: [`${SRC}/core/Config.ts`],
  },
  {
    // A cross-lane test of shared state writes lives in utils/__tests__ but drives clients, core and services: item 2
    // (utils split by domain) moves it next to the services it tests
    from: [`${SRC}/utils/__tests__/SharedStateWrites.test.ts`],
    to: [`${SRC}/clients/**`, `${SRC}/core/**`, `${SRC}/services/**`],
  },
];

/**
 * By design, not temporary: the fast lane's smoke test (a CLI) builds the fast lane through its root and drives it on
 * an in-memory S3.
 */
const DESIGNED_EXCEPTIONS = [
  {
    from: [`${SRC}/cli/fast-lane-smoke.ts`],
    to: [`${SRC}/lanes/fast-lane/**`, `${SRC}/test-utils/MemoryS3.ts`],
  },
];

const element = (type) => ({ element: { type } });

const policies = [
  // Down the layers
  ...Object.entries(LAYERS).map(([type, below]) => ({
    from: element(type),
    allow: below.map((to) => ({ to: element(to) })),
  })),
  // The shared folders and the DI decorators: from everywhere
  { allow: [{ to: element('shared') }, { to: { file: { categories: 'di-api' } } }] },
  // The container and its bindings: composition roots and the test container only
  {
    from: [{ file: { categories: 'composition-root' } }, element('test-utils')],
    allow: { to: element('di') },
  },
  // test-utils is test infrastructure: it may use any layer, and only tests use it
  { from: element('test-utils'), allow: { to: { element: { type: '*' } } } },
  { from: { file: { categories: 'test' } }, allow: { to: element('test-utils') } },
  // A test may name the container's type (what createTestContainer returns), never build the real one
  {
    from: { file: { categories: 'test' } },
    allow: { to: { file: { path: `${SRC}/di/container.ts` } }, dependency: { kind: 'type' } },
  },
  ...[...TEMPORARY_EXCEPTIONS, ...DESIGNED_EXCEPTIONS].map(({ from, to }) => ({
    from: { file: { path: from } },
    allow: { to: { file: { path: to } } },
  })),
];

/** The flat-config entries of the layer rule (eslint.config.js). */
export default [
  {
    files: [`${SRC}/**/*.ts`],
    plugins: { boundaries },
    settings: {
      'boundaries/root-path': ROOT_PATH,
      // Files outside src/ (tests/, the entry points) are described too, so an import of them is checked
      'boundaries/include': ['scripts/dev-worker/**'],
      'boundaries/elements': [
        ...['core', 'clients', 'services', 'commands', 'cli', 'di', 'test-utils'].map((type) => ({
          type,
          pattern: `${SRC}/${type}`,
          partialMatch: false,
        })),
        { type: 'lane', pattern: `${SRC}/lanes/*`, capture: ['lane'], partialMatch: false },
        {
          type: 'shared',
          pattern: `${SRC}/{utils,constants,types,errors,i18n}`,
          partialMatch: false,
        },
      ],
      'boundaries/files': [
        { category: 'test', pattern: '**/__tests__/**' },
        { category: 'di-api', pattern: `${SRC}/di/{decorators,metadata,types}.ts` },
        {
          category: 'composition-root',
          pattern: [`${SRC}/lanes/*/{container,handler,main}.ts`, `${SRC}/cli/*.ts`],
        },
      ],
      // Imports without a suffix (moduleResolution: bundler) resolve to the .ts files
      'import/resolver': { node: { extensions: ['.ts', '.js', '.mjs', '.json'] } },
    },
    rules: {
      // Every file of src/ belongs to one of the folders above: a new top-level folder is classified here first
      'boundaries/no-unknown-files': 'error',
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          // An import of a local file outside every folder above (e.g. tests/) is not allowed either
          checkUnknownLocals: true,
          policies,
        },
      ],
    },
  },
];
