import js from '@eslint/js';
import prettierRecommended from 'eslint-plugin-prettier/recommended';
import unicorn from 'eslint-plugin-unicorn';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const disabledUnicornRules = Object.fromEntries(
  [
    'consistent-boolean-name',
    'filename-case',
    'import-style',
    'isolated-functions',
    'max-nested-calls',
    'name-replacements',
    'no-asterisk-prefix-in-documentation-comments',
    'no-declarations-before-early-exit',
    'no-non-function-verb-prefix',
    'no-null',
    'no-thenable',
    'no-unnecessary-parameters',
    'no-unreadable-for-of-expression',
    'prefer-continue',
    'prefer-default-parameters',
    'prefer-early-return',
    'prefer-event-target',
    'prefer-logical-operator-over-ternary',
    'prefer-minimal-ternary',
    'prefer-module',
    'prefer-promise-with-resolvers',
    'prefer-simple-condition-first',
    'prefer-ternary',
    'prefer-top-level-await',
    'prefer-uint8array-base64',
  ].map((rule) => [`unicorn/${rule}`, 'off']),
);

const e2eRules = {
  ...disabledUnicornRules,
  '@typescript-eslint/explicit-function-return-type': 'off',
  '@typescript-eslint/explicit-module-boundary-types': 'off',
  '@typescript-eslint/interface-name-prefix': 'off',
  '@typescript-eslint/no-explicit-any': 'off',
  '@typescript-eslint/no-floating-promises': 'error',
  'unicorn/single-line-block-comment-style': ['error', 'single-line'],
  curly: 2,
  'object-shorthand': ['error', 'always'],
  'prettier/prettier': 0,
};

export default tseslint.config([
  unicorn.configs.recommended,
  prettierRecommended,
  js.configs.recommended,
  tseslint.configs.recommended,
  { ignores: ['eslint.config.mjs'] },
  {
    languageOptions: {
      ecmaVersion: 5,
      sourceType: 'module',
      globals: { ...globals.node },
      parser: tseslint.parser,
      parserOptions: {
        project: 'tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: e2eRules,
  },
]);
