import { generateIgnorePatterns } from '@totto2727/gitignore-patterns'
import core from 'ultracite/oxlint/core'
import { defineConfig } from 'vite-plus'
import { configDefaults } from 'vitest/config'

import oxlintPluginPreset from './js/package/oxlint-plugin/src/preset.ts'

const ignorePatterns = [...(await generateIgnorePatterns(new URL('.', import.meta.url))), '**/__fixtures__/**']

export default defineConfig({
  fmt: {
    arrowParens: 'always',
    experimentalSortImports: {
      ignoreCase: true,
      newlinesBetween: true,
      order: 'asc',
    },
    experimentalSortPackageJson: true,
    ignorePatterns: [
      ...ignorePatterns,
      // oxlint-disable-next-line eslint/no-warning-comments -- This exclusion is intentionally temporary.
      // TODO: Remove this temporary exclusion once `.agents` is formatter-compatible.
      '.agents/**',
    ],
    jsxSingleQuote: true,
    printWidth: 120,
    semi: false,
    singleQuote: true,
  },
  lint: {
    extends: [core, oxlintPluginPreset],
    ignorePatterns: [...ignorePatterns, '**/skills/**', '**/.script/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        files: ['**/SKILL.md.ts'],
        rules: {
          'unicorn/filename-case': 'off',
        },
      },
      {
        // MDTS document modules and config files are loaded via default export.
        files: ['**/*.md.ts', '**/mdts*.config.ts'],
        rules: {
          'import/no-default-export': 'off',
        },
      },
      {
        files: ['**/*.test.{ts,tsx}', '**/*_test-helper.{ts,tsx}', '**/__tests__/**/*.{ts,tsx}'],
        rules: {
          'no-await-in-loop': 'allow',
        },
      },
    ],
    rules: {
      'func-names': ['error', 'always', { generators: 'never' }],
      'import/extensions': ['error', 'always', { checkTypeImports: true, ignorePackages: true }],
      'jsx-no-new-function-as-prop': 'allow',
      'no-nodejs-modules': 'allow',
      'node/callback-return': 'allow',
      'number-literal-case': 'allow',
      'promise/prefer-await-to-then': 'allow',
      'typescript/promise-function-async': 'allow',
      'unicorn/import-style': 'allow',
    },
  },
  run: {
    tasks: {
      check: {
        command: '',
        dependsOn: ['js:check'],
      },
      ci: {
        command: '',
        dependsOn: ['w:check', 'w:test', 'w:build'],
      },
      fix: {
        command: '',
        dependsOn: ['js:fix'],
      },
      'js:check': {
        command: 'vp check',
      },
      'js:fix': {
        command: 'vp check --fix',
      },
      'js:test': {
        command: 'vp test',
      },
      test: {
        command: '',
        dependsOn: ['js:test'],
      },
      'test:e2e': {
        command: 'vp test run --config vitest.e2e.config.ts',
      },
      'w:build': {
        command: 'vp run -r build',
        dependsOn: ['w:setup'],
      },
      'w:check': {
        command: 'vp run -r check',
        dependsOn: ['w:setup'],
      },
      'w:fix': {
        command: 'vp run -r fix',
        dependsOn: ['w:setup'],
      },
      'w:setup': {
        command: 'vp run -r setup',
      },
      'w:test': {
        command: 'vp run -r test',
        dependsOn: ['w:setup'],
      },
    },
  },
  staged: {
    '*': 'treefmt',
  },
  test: {
    exclude: [...configDefaults.exclude, '**/*.e2e.test.{ts,tsx}'],
    include: ['js/**/*.{test,spec}.{ts,tsx}'],
  },
})
