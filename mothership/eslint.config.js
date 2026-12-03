// ESLint for the mothership: the rules of Assets/template/eslint.config.js (Gentelella v4), for the browser code in
// src/ and, with the TypeScript parser, for the server in server/. Prettier owns layout (npm run format).
import js from '@eslint/js';
import prettierConfig from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// The template's rules, unchanged.
const templateRules = {
  'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
  'no-console': 'warn',
  'no-debugger': 'error',
  'no-alert': 'warn',
  eqeqeq: ['error', 'always'],
  curly: ['error', 'all'],
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-script-url': 'error',
  'no-void': 'error',
  semi: ['error', 'always'],
  quotes: ['error', 'single', { avoidEscape: true }],
  indent: ['warn', 2, { SwitchCase: 1 }],
  'comma-dangle': ['error', 'never'],
  'no-trailing-spaces': 'error',
  'eol-last': 'error'
};

export default [
  js.configs.recommended,
  prettierConfig,
  {
    files: ['src/**/*.js', '*.js'],
    languageOptions: {
      ecmaVersion: 2025,
      sourceType: 'module',
      globals: { ...globals.browser, echarts: 'readonly', process: 'readonly' }
    },
    rules: templateRules
  },
  ...tseslint.configs.recommended.map(c => ({ ...c, files: ['server/**/*.ts', 'tests/**/*.ts'] })),
  {
    files: ['server/**/*.ts', 'tests/**/*.ts'],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      ...templateRules,
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': templateRules['no-unused-vars'],
      '@typescript-eslint/no-explicit-any': 'warn',
      // The server code uses double quotes today; `npm run format` switches it to the template's single quotes.
      quotes: 'off',
      indent: 'off',
      'comma-dangle': 'off',
      'no-console': 'off'
    }
  },
  { ignores: ['node_modules/**', 'dist/**', 'dist-server/**', '**/*.min.js', 'vite.config.js', 'vitest.config.js'] }
];
