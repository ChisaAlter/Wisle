import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import {
  checkVendorProvenance,
  loadProvenance,
  recordTree,
  repoRoot,
  hashFileSet,
} from './check-vendor-provenance.mjs';

function readmeFor(names) {
  const rows = names.map((n) => `| \`${n}/\` | x | x | x | x | x | x |`).join('\n');
  return `# vendor\n\n| Tree | A | B | C | D | E | F |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows}\n`;
}

const SAMPLE_PIN = {
  repo: 'https://github.com/deepseek-ai/deepseek-harness.git',
  ref: 'dsh-v0.2.3-alpha.2',
  sha: '4b399c39a6d1479cd84ca591b4d7c88e24d38a96',
  npm: '0.2.3-alpha.2',
};

/**
 * Build a temp vendor/ fixture. `trees` maps dir name → { files, entry } where
 * `files` are relative-path → content and `entry` is the provenance entry or a
 * `(pkgDir) => entry` function evaluated after the files exist (for seeding
 * hashes). Entries may be omitted to model unregistered directories.
 */
async function withVendor(trees, fn, {
  vendorFiles = {},
  externalTrees = {},
  rootFiles = {},
  readmeNames,
} = {}) {
  return withOwnedTempDir('vendor-provenance-test-', async (tmp) => {
    const vendorDir = path.join(tmp, 'vendor');
    fs.mkdirSync(vendorDir, { recursive: true });
    for (const [rel, content] of Object.entries(rootFiles)) {
      const file = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    for (const [rel, content] of Object.entries(vendorFiles)) {
      const file = path.join(vendorDir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const registry = { version: 1, trees: {} };
    for (const [name, spec] of Object.entries(trees)) {
      const pkgDir = path.join(vendorDir, name);
      for (const [rel, content] of Object.entries(spec.files ?? {})) {
        const file = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      const entry = typeof spec.entry === 'function' ? spec.entry(pkgDir) : spec.entry;
      if (entry) registry.trees[name] = entry;
    }
    if (Object.keys(externalTrees).length > 0) {
      registry.externalTrees = {};
      for (const [name, spec] of Object.entries(externalTrees)) {
        const relPath = spec.path ?? name;
        const pkgDir = path.join(tmp, relPath);
        for (const [rel, content] of Object.entries(spec.files ?? {})) {
          const file = path.join(pkgDir, rel);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        }
        const entry = typeof spec.entry === 'function' ? spec.entry(pkgDir) : spec.entry;
        if (entry) registry.externalTrees[name] = entry;
      }
    }
    fs.writeFileSync(
      path.join(vendorDir, 'provenance.json'),
      `${JSON.stringify(registry, null, 2)}\n`,
    );
    const namesForReadme = readmeNames ?? [...Object.keys(trees), ...Object.keys(externalTrees)];
    fs.writeFileSync(path.join(vendorDir, 'README.md'), readmeFor(namesForReadme));
    return fn(vendorDir, tmp);
  });
}

const BUILD_SCRIPT = `import fs from 'node:fs';
fs.mkdirSync('lib', { recursive: true });
fs.writeFileSync('lib/out.js', '// built\\n' + fs.readFileSync('src/in.js', 'utf8'));
`;

function hashedEntry(pkgDir) {
  return {
    kind: 'hashed',
    origin: 'fixture',
    esbuildHook: false,
    recordCommands: [['rebuild.mjs']],
    hashed: {
      sources: ['src'],
      artifacts: ['lib/out.js'],
      sourceHash: hashFileSet(pkgDir, ['src']).digest,
      artifactHash: hashFileSet(pkgDir, ['lib/out.js']).digest,
    },
  };
}

const HASHED_FILES = {
  'src/in.js': 'export const v = 1;\n',
  'lib/out.js': '// built\nexport const v = 1;\n',
  'rebuild.mjs': BUILD_SCRIPT,
};

test('an unregistered vendor directory fails and README/provenance disagreement is flagged', async () => {
  await withVendor({ ghost: { files: { 'index.js': 'x' } } }, async (vendorDir) => {
    const problems = await checkVendorProvenance(vendorDir);
    assert.ok(problems.some((p) => p.includes('vendor/ghost is not registered')));
    assert.ok(problems.some((p) => p.includes('README table row "ghost/"')));
  });
});

test('a fully consistent registration passes', async () => {
  await withVendor({
    plain: {
      files: { 'lib/index.js': '// hand maintained\n' },
      entry: { kind: 'source', origin: 'fixture-owned' },
    },
    pinned: {
      files: { 'package.json': JSON.stringify({ name: 'pinned-fixture', version: SAMPLE_PIN.npm }) },
      entry: { kind: 'pinned', origin: 'fixture', pin: 'pin.json' },
    },
    pad: {
      files: { 'lib/index.js': 'bundle\n', 'package.json': '{}' },
      entry: (pkgDir) => ({
        kind: 'artifacts',
        origin: 'fixture',
        artifacts: { paths: ['.'], artifactHash: hashFileSet(pkgDir, ['.']).digest },
      }),
    },
    gen: { files: HASHED_FILES, entry: hashedEntry },
    bund: {
      files: {
        'src/in.js': 'export const v = 1;\n',
        'lib/out.js': '// built\nexport const v = 1;\n',
        'build.mjs': BUILD_SCRIPT,
      },
      entry: {
        kind: 'rebuild',
        origin: 'fixture',
        rebuild: {
          inputs: ['src', 'build.mjs'],
          commands: [['build.mjs']],
          outputs: ['lib/out.js'],
          esbuildHook: false,
        },
      },
    },
  }, async (vendorDir) => {
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
  }, {
    vendorFiles: { 'pin.json': `${JSON.stringify(SAMPLE_PIN, null, 2)}\n` },
  });
});

test('artifacts kind: a hand-edited packaged file fails and --record re-baselines after resync', async () => {
  await withVendor({
    pad: {
      files: { 'lib/index.js': 'bundle\n', 'package.json': '{}' },
      entry: (pkgDir) => ({
        kind: 'artifacts',
        origin: 'fixture',
        artifacts: { paths: ['.'], artifactHash: hashFileSet(pkgDir, ['.']).digest },
      }),
    },
  }, async (vendorDir) => {
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
    fs.appendFileSync(path.join(vendorDir, 'pad/lib/index.js'), '// sneaky edit\n');
    const problems = await checkVendorProvenance(vendorDir);
    assert.ok(problems.some((p) => p.includes('pad') && p.includes('artifact set hash')));
    const result = await recordTree(vendorDir, 'pad');
    assert.equal(result.wrote, true);
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
  });
});

test('hashed kind: artifact changed without source change is flagged as hand-edited', async () => {
  await withVendor({ gen: { files: HASHED_FILES, entry: hashedEntry } }, async (vendorDir) => {
    fs.writeFileSync(path.join(vendorDir, 'gen/lib/out.js'), '// built\n// tampered\n');
    const problems = await checkVendorProvenance(vendorDir);
    assert.ok(problems.some((p) => p.includes('gen') && p.includes('hand-edited')));
  });
});

test('hashed kind: source change without rebuilt artifacts fails until --record rebuilds', async () => {
  await withVendor({ gen: { files: HASHED_FILES, entry: hashedEntry } }, async (vendorDir) => {
    fs.writeFileSync(path.join(vendorDir, 'gen/src/in.js'), 'export const v = 2;\n');
    const problems = await checkVendorProvenance(vendorDir);
    assert.ok(problems.some((p) => p.includes('gen') && p.includes('not rebuilt')));
    await recordTree(vendorDir, 'gen');
    assert.equal(
      fs.readFileSync(path.join(vendorDir, 'gen/lib/out.js'), 'utf8'),
      '// built\nexport const v = 2;\n',
    );
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
  });
});

test('rebuild kind: byte-compare catches tampering and --record rebuilds in place', async () => {
  const entry = {
    kind: 'rebuild',
    origin: 'fixture',
    esbuildHook: false,
    rebuild: {
      inputs: ['src', 'build.mjs'],
      commands: [['build.mjs']],
      outputs: ['lib/out.js'],
      esbuildHook: false,
    },
  };
  await withVendor({
    bund: {
      files: {
        'src/in.js': 'export const v = 1;\n',
        'lib/out.js': '// built\nexport const v = 1;\n',
        'build.mjs': BUILD_SCRIPT,
      },
      entry,
    },
  }, async (vendorDir) => {
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
    fs.appendFileSync(path.join(vendorDir, 'bund/lib/out.js'), '// tampered\n');
    const problems = await checkVendorProvenance(vendorDir);
    assert.ok(problems.some((p) => p.includes('bund') && p.includes('clean rebuild')));
    await recordTree(vendorDir, 'bund');
    assert.equal(
      fs.readFileSync(path.join(vendorDir, 'bund/lib/out.js'), 'utf8'),
      '// built\nexport const v = 1;\n',
    );
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
  });
});

// A build.mjs that reaches out of its own tree the way dsh-im reaches into
// dsh-shared: ../sib resolves next to the staged copy only when the sibling
// is staged too.
const CROSS_TREE_BUILD = `import fs from 'node:fs';
import { marker } from '../sib/lib/value.mjs';
fs.mkdirSync('lib', { recursive: true });
fs.writeFileSync('lib/out.js', '// built\\n' + marker + '\\n' + fs.readFileSync('src/in.js', 'utf8'));
`;

const CROSS_TREE_FILES = {
  'src/in.js': 'export const v = 1;\n',
  'lib/out.js': '// built\nexport const sib = 1;\nexport const v = 1;\n',
  'build.mjs': CROSS_TREE_BUILD,
};

const SIB_TREES = {
  sib: {
    files: { 'lib/value.mjs': 'export const marker = \'export const sib = 1;\';\n' },
    entry: { kind: 'source', origin: 'fixture-owned' },
  },
};

test('rebuild kind: staged siblings let cross-tree imports resolve', async () => {
  await withVendor({
    ...SIB_TREES,
    bund: {
      files: CROSS_TREE_FILES,
      entry: {
        kind: 'rebuild',
        origin: 'fixture',
        esbuildHook: false,
        rebuild: {
          inputs: ['src', 'build.mjs'],
          siblings: ['sib'],
          commands: [['build.mjs']],
          outputs: ['lib/out.js'],
          esbuildHook: false,
        },
      },
    },
  }, async (vendorDir) => {
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);
  });
});

test('rebuild kind: an undeclared cross-tree import fails naming the missing path', async () => {
  await withVendor({
    ...SIB_TREES,
    bund: {
      files: CROSS_TREE_FILES,
      entry: {
        kind: 'rebuild',
        origin: 'fixture',
        esbuildHook: false,
        rebuild: {
          inputs: ['src', 'build.mjs'],
          commands: [['build.mjs']],
          outputs: ['lib/out.js'],
          esbuildHook: false,
        },
      },
    },
  }, async (vendorDir) => {
    const problems = await checkVendorProvenance(vendorDir);
    assert.ok(problems.some((p) => p.includes('bund') && p.includes('build command failed')));
    const detail = problems.find((p) => p.includes('build command failed'));
    assert.ok(detail.includes('sib') && detail.includes('value.mjs'));
  });
});

test('pinned kind: enforces pin schema, pin file existence, version alignment, and assertDesktopForks', async () => {
  // Missing pin field fails schema check.
  await withVendor({
    'deepseek-harness': {
      files: { 'package.json': JSON.stringify({ version: SAMPLE_PIN.npm }) },
      entry: { kind: 'pinned', origin: 'fixture' },
    },
  }, async (vendorDir) => {
    const problems = await checkVendorProvenance(vendorDir, { assertDesktopForks: () => {} });
    assert.ok(problems.some((p) => p.includes('deepseek-harness') && p.includes('requires a non-empty "pin"')));
  });

  // Missing pin file fails.
  await withVendor({
    'deepseek-harness': {
      files: { 'package.json': JSON.stringify({ version: SAMPLE_PIN.npm }) },
      entry: { kind: 'pinned', origin: 'fixture', pin: 'harness-upstream.json' },
    },
  }, async (vendorDir) => {
    const problems = await checkVendorProvenance(vendorDir, { assertDesktopForks: () => {} });
    assert.ok(problems.some((p) => p.includes('deepseek-harness') && p.includes('declared pin file "harness-upstream.json" is missing')));
  });

  // Version mismatch fails, and desktop forks failure fails.
  await withVendor({
    'deepseek-harness': {
      files: { 'package.json': JSON.stringify({ version: '0.2.2-rc.1' }) },
      entry: { kind: 'pinned', origin: 'fixture', pin: 'harness-upstream.json' },
    },
  }, async (vendorDir) => {
    const mismatchProblems = await checkVendorProvenance(vendorDir, { assertDesktopForks: () => {} });
    assert.ok(mismatchProblems.some((p) => p.includes('deepseek-harness') && p.includes('0.2.2-rc.1') && p.includes(SAMPLE_PIN.npm)));

    fs.writeFileSync(
      path.join(vendorDir, 'deepseek-harness/package.json'),
      JSON.stringify({ version: SAMPLE_PIN.npm }),
    );
    assert.deepEqual(await checkVendorProvenance(vendorDir, { assertDesktopForks: () => {} }), []);

    const forkProblems = await checkVendorProvenance(vendorDir, {
      assertDesktopForks: () => {
        throw new Error('missing desktop fork marker');
      },
    });
    assert.ok(forkProblems.some((p) => p.includes('deepseek-harness') && p.includes('missing desktop fork marker')));
  }, {
    vendorFiles: { 'harness-upstream.json': `${JSON.stringify(SAMPLE_PIN, null, 2)}\n` },
  });
});

test('externalTrees: verifies root dsh-acp artifacts, supports --record, and flags unregistered extraResources', async () => {
  const acpBuildScript = `import fs from 'node:fs';
fs.mkdirSync('client', { recursive: true });
fs.mkdirSync('lib/vendor', { recursive: true });
fs.writeFileSync('client/client.js', '// client\\n' + fs.readFileSync('client-src/index.js', 'utf8'));
fs.writeFileSync('lib/vendor/agent-runtime.cjs', '// runtime\\n' + fs.readFileSync('tools/runtime-build/entry.ts', 'utf8'));
fs.writeFileSync('lib/vendor/mcp-bridge.cjs', '// bridge\\n' + fs.readFileSync('tools/runtime-build/bridge-entry.ts', 'utf8'));
`;
  const acpFiles = {
    'package.json': JSON.stringify({ name: 'dsh-acp-agents', version: '0.5.0' }),
    'client-src/index.js': 'export const client = 1;\n',
    'tools/runtime-build/entry.ts': 'export const runtime = 1;\n',
    'tools/runtime-build/bridge-entry.ts': 'export const bridge = 1;\n',
    'tools/build-all.mjs': acpBuildScript,
    'client/client.js': '// client\nexport const client = 1;\n',
    'lib/vendor/agent-runtime.cjs': '// runtime\nexport const runtime = 1;\n',
    'lib/vendor/mcp-bridge.cjs': '// bridge\nexport const bridge = 1;\n',
  };
  const rootPkg = JSON.stringify({
    name: 'fixture-root',
    build: {
      extraResources: [
        { from: 'vendor', to: 'vendor' },
        { from: 'dsh-acp', to: 'dsh-acp' },
      ],
    },
  });

  await withVendor({}, async (vendorDir, tmpRoot) => {
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);

    // Tampering with client/client.js is detected.
    fs.appendFileSync(path.join(tmpRoot, 'dsh-acp/client/client.js'), '// tampered\n');
    const clientProblems = await checkVendorProvenance(vendorDir);
    assert.ok(clientProblems.some((p) => p.includes('dsh-acp') && p.includes('hand-edited')));

    // Re-recording restores clean build and hashes.
    await recordTree(vendorDir, 'dsh-acp');
    assert.deepEqual(await checkVendorProvenance(vendorDir), []);

    // Tampering with lib/vendor/agent-runtime.cjs is detected.
    fs.appendFileSync(path.join(tmpRoot, 'dsh-acp/lib/vendor/agent-runtime.cjs'), '// tampered\n');
    const runtimeProblems = await checkVendorProvenance(vendorDir);
    assert.ok(runtimeProblems.some((p) => p.includes('dsh-acp') && p.includes('hand-edited')));

    // Adding an unregistered non-vendor directory to build.extraResources fails.
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({
        name: 'fixture-root',
        build: {
          extraResources: [
            { from: 'vendor', to: 'vendor' },
            { from: 'dsh-acp', to: 'dsh-acp' },
            { from: 'unregistered-plugin', to: 'unregistered-plugin' },
          ],
        },
      }),
    );
    const extraProblems = await checkVendorProvenance(vendorDir);
    assert.ok(extraProblems.some((p) => p.includes('unregistered-plugin') && p.includes('externalTrees')));
  }, {
    rootFiles: { 'package.json': rootPkg },
    externalTrees: {
      'dsh-acp': {
        path: 'dsh-acp',
        files: acpFiles,
        entry: (pkgDir) => ({
          path: 'dsh-acp',
          kind: 'hashed',
          origin: 'https://github.com/ChisaAlter/dsh-acp-agents.git v0.5.0 (MIT)',
          esbuildHook: false,
          source: {
            repo: 'https://github.com/ChisaAlter/dsh-acp-agents.git',
            version: '0.5.0',
          },
          hashed: {
            sources: ['client-src', 'tools/runtime-build'],
            artifacts: ['client/client.js', 'lib/vendor/agent-runtime.cjs', 'lib/vendor/mcp-bridge.cjs'],
            sourceHash: hashFileSet(pkgDir, ['client-src', 'tools/runtime-build']).digest,
            artifactHash: hashFileSet(pkgDir, ['client/client.js', 'lib/vendor/agent-runtime.cjs', 'lib/vendor/mcp-bridge.cjs']).digest,
          },
          recordCommands: [['tools/build-all.mjs']],
        }),
      },
    },
  });
});

test('repository provenance.json disables esbuildHook for externalTrees.dsh-acp so --record uses its own pinned esbuild', () => {
  const { data } = loadProvenance(path.join(repoRoot, 'vendor'));
  assert.equal(data.externalTrees?.['dsh-acp']?.esbuildHook, false);
});
