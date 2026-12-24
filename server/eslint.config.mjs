import js from '@eslint/js';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { importX } from 'eslint-plugin-import-x';
import eslintConfigPrettier from 'eslint-config-prettier';
import oxlint from 'eslint-plugin-oxlint';
import eslintPluginUnicorn from 'eslint-plugin-unicorn';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import { fileURLToPath } from 'node:url';
import typescriptEslint from 'typescript-eslint';

export default defineConfig([
  eslintPluginUnicorn.configs.recommended,
  js.configs.recommended,
  typescriptEslint.configs.recommended,
  importX.flatConfigs.recommended,
  importX.flatConfigs.typescript,
  {
    ignores: ['eslint.config.mjs'],
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      globals: {
        ...globals.node,
      },

      parser: typescriptEslint.parser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },

    rules: {
      '@typescript-eslint/interface-name-prefix': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      // Type-aware rules run in oxlint --type-aware (.oxlintrc.json) via native tsgo.
      // Intentionally disable the 12 unicorn@78 rules whose shared helpers (isKnownNonString,
      // isKnownNonArray, isKnownNonBoolean, isKnownNonPromise via rules/utils/types.js) rely on
      // parserServices.program to skip non-builtin receivers (e.g. repositories.assetEdit.replaceAll,
      // Kysely/Buffer methods, boolean === comparisons); without parserOptions.project they emit
      // 117 false positives across server/src.
      'unicorn/no-array-callback-reference': 'off',
      'unicorn/no-array-method-this-argument': 'off',
      'unicorn/no-array-reverse': 'off',
      'unicorn/no-chained-comparison': 'off',
      'unicorn/no-negated-array-predicate': 'off',
      'unicorn/no-unsafe-string-replacement': 'off',
      'unicorn/no-useless-length-check': 'off',
      'unicorn/no-useless-spread': 'off',
      'unicorn/prefer-array-flat': 'off',
      'unicorn/prefer-includes': 'off',
      'unicorn/prefer-then-catch': 'off',
      'unicorn/no-useless-boolean-cast': 'off',
      // Keep the pre-upgrade documentation and parameter style policy.
      'unicorn/no-asterisk-prefix-in-documentation-comments': 'off',
      'unicorn/no-unnecessary-parameters': 'off',
      // shortcut: restore widened style rules after focused reviews of the affected files.
      'unicorn/prefer-ternary': 'off',
      'unicorn/prefer-early-return': 'off',
      'unicorn/prefer-continue': 'off',
      'unicorn/no-unnecessary-array-flat-map': 'off',
      'unicorn/prefer-combined-guards': 'off',
      'unicorn/prefer-default-parameters': 'off',
      'unicorn/prefer-logical-operator-over-ternary': 'off',
      'unicorn/prefer-minimal-ternary': 'off',
      'unicorn/prefer-type-error': 'off',
      'unicorn/no-negated-condition': 'off',
      'unicorn/consistent-conditional-object-spread': 'off',
      'unicorn/prefer-group-by': 'off',
      'unicorn/prefer-set-methods': 'off',
      'unicorn/prefer-single-object-destructuring': 'off',
      'unicorn/prefer-array-from-async': 'off',
      'unicorn/prefer-array-flat-map': 'off',
      'unicorn/no-immediate-mutation': 'off',
      'unicorn/name-replacements': 'off',
      'unicorn/filename-case': 'off',
      'unicorn/no-null': 'off',
      'unicorn/prefer-top-level-await': 'off',
      'unicorn/prefer-event-target': 'off',
      'unicorn/no-thenable': 'off',
      'unicorn/import-style': 'off',
      'unicorn/prefer-structured-clone': 'off',
      'unicorn/no-for-loop': 'off',
      'unicorn/no-array-sort': 'off',
      'unicorn/no-unreadable-for-of-expression': 'off',
      'unicorn/no-break-in-nested-loop': 'off',
      'unicorn/no-top-level-assignment-in-function': 'off',
      'unicorn/consistent-function-scoping': 'off',
      'unicorn/no-await-expression-member': 'off',
      'unicorn/prefer-uint8array-base64': 'off',
      'unicorn/max-nested-calls': 'off',
      'unicorn/no-declarations-before-early-exit': 'off',
      'unicorn/no-unreadable-object-destructuring': 'off',
      'unicorn/single-line-block-comment-style': ['error', 'single-line'],
      // maybe we do want to enable this later. TBD
      'unicorn/prefer-await': 'off',
      'unicorn/consistent-class-member-order': 'off',
      'unicorn/class-reference-in-static-methods': ['error', { preferThis: false, preferSuper: false }],
      'unicorn/no-unsafe-property-key': 'off',
      'unicorn/consistent-boolean-name': 'off',
      'unicorn/no-computed-property-existence-check': 'off',
      'unicorn/no-non-function-verb-prefix': 'off',
      'unicorn/prefer-simple-condition-first': 'off',
      // Type-aware rules run in oxlint --type-aware (.oxlintrc.json).
      'unicorn/require-array-sort-compare': 'off',
      'require-await': 'off',
      curly: 2,
      'object-shorthand': ['error', 'always'],
      eqeqeq: 'error',
      'import-x/no-named-as-default': 'off',
      'import-x/order': [
        'error',
        {
          groups: [['builtin', 'external'], 'index', ['parent', 'sibling', 'type']],
          alphabetize: { order: 'asc' },
          named: true,
        },
      ],
      'import-x/newline-after-import': 'error',
      'import-x/no-empty-named-blocks': 'error',

      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['.*'],
              message: 'Relative imports are not allowed.',
            },
          ],
        },
      ],

      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: { globals: globals.node, ecmaVersion: 'latest', sourceType: 'module' },
  },
  {
    files: ['src/controllers/mcp.controller{,.spec}.ts', 'src/services/mcp.service{,.spec}.ts'],
    settings: {
      'import-x/resolver-next': [
        // The SDK's wildcard types export appends .d.ts to the JS subpath. Resolve the ESM export.
        createTypeScriptImportResolver({
          project: `${import.meta.dirname}/tsconfig.eslint.json`,
          conditionNames: ['import', 'node', 'default'],
        }),
      ],
    },
  },
  {
    // These Node runtime tests exercise the built entry point; dist is intentionally absent before build.
    files: ['test/runtime/emails.test.mjs'],
    rules: { 'import-x/no-unresolved': 'off' },
  },
  eslintConfigPrettier,
  ...oxlint
    .buildFromOxlintConfigFile(fileURLToPath(new URL('.oxlintrc.json', import.meta.url)))
    .filter((config) => config.name !== 'oxlint/oxlint-config-ignore-patterns'),
  {
    files: ['src/utils/media.ts'],
    rules: {
      // Constructor defaults intentionally allocate independent tuning state for each instance.
      'unicorn/no-object-as-default-parameter': 'off',
    },
  },
]);
