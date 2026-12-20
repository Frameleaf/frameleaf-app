import js from '@eslint/js';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import eslintPluginUnicorn from 'eslint-plugin-unicorn';
import globals from 'globals';
import typescriptEslint from 'typescript-eslint';

export default typescriptEslint.config([
  eslintPluginUnicorn.configs.recommended,
  eslintPluginPrettierRecommended,
  js.configs.recommended,
  typescriptEslint.configs.recommended,
  {
    ignores: ['eslint.config.mjs', 'dist'],
  },
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parser: typescriptEslint.parser,
      ecmaVersion: 2023,
      sourceType: 'module',
      parserOptions: {
        project: 'tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/interface-name-prefix': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/require-array-sort-compare': 'error',
      curly: 'error',
      'object-shorthand': ['error', 'always'],
      'prettier/prettier': 'off',
      'unicorn/consistent-class-member-order': 'off',
      'unicorn/import-style': 'off',
      'unicorn/name-replacements': 'off',
      'unicorn/no-asterisk-prefix-in-documentation-comments': 'off',
      'unicorn/no-declarations-before-early-exit': 'off',
      'unicorn/no-process-exit': 'off',
      'unicorn/no-unnecessary-array-flat-map': 'off',
      'unicorn/no-unnecessary-parameters': 'off',
      'unicorn/no-unreadable-for-of-expression': 'off',
      'unicorn/prefer-combined-guards': 'off',
      'unicorn/prefer-continue': 'off',
      'unicorn/prefer-early-return': 'off',
      'unicorn/prefer-module': 'off',
      'unicorn/prefer-simple-condition-first': 'off',
      'unicorn/prefer-ternary': 'off',
      'unicorn/require-array-sort-compare': 'off',
      'unicorn/single-line-block-comment-style': ['error', 'single-line'],
    },
  },
  {
    // SQLite bindings and API DTOs require `null` rather than `undefined`.
    files: ['src/commands/migrate/**/*.ts'],
    rules: {
      'unicorn/no-null': 'off',
    },
  },
]);
