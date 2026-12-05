import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import globals from 'globals';

export default [
  { ignores: ['**/node_modules/**', '**/.terraform/**', 'modules/stack/lambda/layer/**'] },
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
  eslintConfigPrettier,
];
