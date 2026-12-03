// ESLint for the tools: the rules of Assets/template/eslint.config.js (Gentelella v4) applied to TypeScript with
// typescript-eslint. Prettier owns layout (npm run format), so the template's layout rules (quotes, indent,
// trailing commas) are left to it; until the first format, `curly` and `eqeqeq` are warnings, not errors.
import js from '@eslint/js';
import prettierConfig from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default [
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettierConfig,
  {
    files: ['**/*.ts', '**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 2025, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-debugger': 'error',
      eqeqeq: ['warn', 'always'],
      curly: ['warn', 'multi-line'],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-script-url': 'error',
      // `void promise;` marks a promise that is deliberately not awaited (a TypeScript idiom); `void 0` stays an error.
      'no-void': ['error', { allowAsStatement: true }],
      '@typescript-eslint/no-unused-expressions': ['error', { allowTernary: true, allowShortCircuit: true }],
      // Non-breaking spaces in regular expressions and templates match what users type and paste.
      'no-irregular-whitespace': ['error', { skipStrings: true, skipRegExps: true, skipTemplates: true, skipComments: true }],
      'no-trailing-spaces': 'error',
      'eol-last': 'error'
    }
  },
  { ignores: ['node_modules/**', 'dist/**', 'samples/**'] }
];
