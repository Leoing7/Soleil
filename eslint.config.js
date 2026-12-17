'use strict';
const js = require('@eslint/js');
const globals = require('globals');

const unused = {
  args: 'after-used',
  argsIgnorePattern: '^_',
  varsIgnorePattern: '^_',
  caughtErrorsIgnorePattern: '^_',
  ignoreRestSiblings: true,
};

module.exports = [
  { ignores: ['.ui-shots/**', 'node_modules/**', 'dist/**', 'release/**', 'gui-smoke-out/**', 'gui-v4-out/**',
    'android/.gradle/**', 'android/_rubbish/**', 'android/nodejs-mobile/**', 'android/**/build/**', 'android/app/.cxx/**',
    'ios/smoke-out/**', 'ios/**/.build/**', 'mobile/smoke-out/**',
    'android/app/src/main/assets/web/**', 'ios/SSHDeckApp/Resources/web/**'] },
  {
    files: ['**/*.js'],
    ...js.configs.recommended,
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', unused],
      'no-undef': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    files: ['src/renderer/**/*.js', 'mobile/web/**/*.js'],
    languageOptions: { sourceType: 'module', globals: globals.browser },
  },
  {
    files: ['**/*.js'],
    ignores: ['src/renderer/**/*.js', 'mobile/web/**/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
  },
  // These existing parsers recognize terminal escapes and other control bytes.
  {
    files: [
      'src/core/{remote,sftp,terminal}.js',
      'src/main/{edits,termlog}.js',
      'test/runtime-test.js',
      'mobile/web/{terminal,terminal-paste}.js',
    ],
    rules: { 'no-control-regex': 'off' },
  },
  // Evaluated directly in JavaScriptCore by SSHDeckCore.
  {
    files: ['ios/Packages/SSHDeckCore/Sources/SSHDeckCore/Resources/command-guard.js'],
    rules: { 'no-unused-vars': ['error', { ...unused, varsIgnorePattern: '^(?:_|detectDangerousCommand)$' }] },
  },
  // Keep pre-existing checks of unchanged core and test code scoped to their files.
  { files: ['src/core/{activity,terminal}.js'], linterOptions: { reportUnusedDisableDirectives: 'off' } },
  { files: ['src/core/mcp.js'], rules: { 'no-prototype-builtins': 'off' } },
  { files: ['src/core/pool.js'], rules: { 'prefer-const': 'off' } },
  {
    files: ['src/core/sftp.js'],
    rules: { 'no-unused-vars': ['error', { ...unused, varsIgnorePattern: '^(?:_|(?:PassThrough|p)$)' }] },
  },
  {
    files: ['src/core/shellfs.js'],
    rules: { 'no-unused-vars': ['error', { ...unused, varsIgnorePattern: '^(?:_|counted$)' }] },
  },
  {
    files: ['test/docker-test.js'],
    rules: {
      'no-unused-vars': ['error', { ...unused, caughtErrorsIgnorePattern: '^(?:_|e$)' }],
      'prefer-const': 'off',
    },
  },
  {
    files: ['test/real-remote-e2e.js'],
    rules: { 'no-unused-vars': ['error', { ...unused, varsIgnorePattern: '^(?:_|fs$)' }] },
  },
];
