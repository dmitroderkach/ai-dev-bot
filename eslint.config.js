import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import globals from 'globals';
import devWorkerLayers from './eslint/dev-worker-layers.js';

/**
 * The "never quiet" rule (docs/DEV_WORKER.md, "Failures"): outside the clients and BestEffort, a failure is never
 * swallowed. Forbidden: empty catch blocks, `.catch(() => {})` / `.catch(() => null)` style handlers that drop the
 * error, and a promise handler that ignores its error argument entirely. Classify the call instead: let it throw
 * (critical, reported at the boundary) or wrap it in BestEffort.run (logged and counted).
 */
const noSwallowedFailures = [
  'error',
  {
    selector: 'CatchClause > BlockStatement[body.length=0]',
    message:
      'Empty catch: let the error reach the boundary (critical) or use BestEffort.run (best effort).',
  },
  {
    selector:
      "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[params.length=0]",
    message:
      '.catch(() => …) drops the error: let it reach the boundary or use BestEffort.run (best effort).',
  },
  {
    selector:
      "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[body.type='Literal']",
    message:
      '.catch(() => <value>) drops the error: let it reach the boundary or use BestEffort.run (best effort).',
  },
  {
    selector:
      "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[body.type='Identifier'][body.name='undefined']",
    message:
      '.catch(() => undefined) drops the error: let it reach the boundary or use BestEffort.run (best effort).',
  },
];

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/.terraform/**',
      'modules/stack/lambda/layer/**',
      'scripts/dev-worker/dist/**',
      // The committed bundle of the setup-telegram CLI (generated: npm run build:setup)
      'scripts/dev-worker/release/**',
    ],
  },
  js.configs.recommended,
  {
    // Node scripts: the dev worker, the fast lane, the on-call and Claude Code update helpers
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.node, ecmaVersion: 'latest', sourceType: 'module' },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-empty-pattern': 'off',
    },
  },
  {
    // CommonJS scripts run as plain executables (e.g. the fake `aws` of the worker end-to-end test)
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
  },
  // TypeScript (scripts/dev-worker): the userscript's rules, type-aware
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ['scripts/dev-worker/**/*.ts'],
  })),
  {
    files: ['scripts/dev-worker/**/*.ts'],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        project: './scripts/dev-worker/tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-unused-private-class-members': 'off',
      '@typescript-eslint/no-unused-private-class-members': 'error',
      // Require await or explicit void for async function calls
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true, ignoreIIFE: false }],
      // Prevent misuse of Promises in conditions, comparisons, etc.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksConditionals: true, checksVoidReturn: false },
      ],
      'no-empty-pattern': 'off',
    },
  },
  {
    // All production code of the scripts (not tests or the integration test harness's fakes): no swallowed failures
    files: ['scripts/**/*.{ts,mjs,js,cjs}'],
    ignores: ['scripts/**/__tests__/**', 'scripts/**/*.test.*', 'scripts/dev-worker/tests/**'],
    rules: { 'no-restricted-syntax': noSwallowedFailures },
  },
  // The dev worker's layers: dependencies point down only (eslint/dev-worker-layers.js)
  ...devWorkerLayers,
  eslintConfigPrettier,
];
