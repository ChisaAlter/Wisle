// Zero-dependency manifest of all bundled first-party plugin test suites.
// Shared by `scripts/run-plugin-tests.mjs` and `scripts/check-regression-guards.mjs`
// so adding a new bundled plugin with test files without wiring it here fails CI.

/** @typedef {{ dir: string, globs: readonly string[] }} PureNodePluginSuite */
/** @typedef {{ dir: string, globs: readonly string[], runner: string, cleanupDirs: readonly string[], useEsbuildHook?: boolean }} BuildBackedPluginSuite */

/** @type {readonly PureNodePluginSuite[]} */
export const PURE_NODE_PLUGIN_SUITES = [
  {
    dir: 'vendor/dsh-deepseek-tools',
    globs: [
      'vendor/dsh-deepseek-tools/tests/*.test.mjs',
      'vendor/dsh-deepseek-tools/lib/desktop-confirm.test.js',
    ],
  },
  {
    dir: 'vendor/dsh-remote',
    globs: ['vendor/dsh-remote/lib/*.test.js'],
  },
  {
    dir: 'vendor/dsh-whale',
    globs: [
      'vendor/dsh-whale/tests/*.test.mjs',
      'vendor/dsh-whale/src/client/**/*.test.mjs',
    ],
  },
  {
    dir: 'vendor/dsh-cloud-v2',
    globs: ['vendor/dsh-cloud-v2/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-im',
    globs: [
      'vendor/dsh-im/*.test.mjs',
      'vendor/dsh-im/tests/*.test.mjs',
    ],
  },
  {
    dir: 'vendor/dsh-task-control',
    globs: ['vendor/dsh-task-control/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-platform-session',
    globs: ['vendor/dsh-platform-session/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-shared',
    globs: ['vendor/dsh-shared/lib/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-engineering-policy',
    globs: ['vendor/dsh-engineering-policy/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-continuous-mode',
    globs: ['vendor/dsh-continuous-mode/tests/*.test.mjs'],
  },
  {
    dir: 'dsh-acp',
    globs: ['dsh-acp/tests/*.test.mjs'],
  },
];

/** @type {readonly BuildBackedPluginSuite[]} */
export const BUILD_BACKED_PLUGIN_SUITES = [
  {
    dir: 'vendor/dsh-usage-panel',
    globs: ['vendor/dsh-usage-panel/tests/**/*.test.ts'],
    runner: 'vendor/dsh-usage-panel/scripts/run-tests.mjs',
    cleanupDirs: ['vendor/dsh-usage-panel/tests-dist'],
    useEsbuildHook: true,
  },
];

/** @returns {string[]} */
export function getAllPureNodePluginGlobs() {
  return PURE_NODE_PLUGIN_SUITES.flatMap((suite) => [...suite.globs]);
}

/** @returns {Map<string, readonly string[]>} */
export function getPluginTestManifestMap() {
  /** @type {Map<string, readonly string[]>} */
  const map = new Map();
  for (const suite of PURE_NODE_PLUGIN_SUITES) {
    map.set(suite.dir, suite.globs);
  }
  for (const suite of BUILD_BACKED_PLUGIN_SUITES) {
    map.set(suite.dir, suite.globs);
  }
  return map;
}
