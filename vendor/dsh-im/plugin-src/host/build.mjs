import { mkdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { larkSdkHandshakePatch } from './lark-sdk-handshake-patch.mjs';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(sourceDirectory, '../..');
const sharedSiblingRoot = resolve(packageRoot, '../dsh-shared');
const outdir = resolve(packageRoot, 'lib');
const outputPath = resolve(outdir, 'index.js');
const channelsOutdir = resolve(outdir, 'channels');
const chunksOutdir = resolve(outdir, 'chunks');
const externalRuntimePackages = [
  '@tencent-connect/qqbot-connector',
  '@tencent-connect/qqbot-nodejs',
  '@wecom/aibot-node-sdk',
  'dingtalk-stream',
  'qrcode',
];
const external = externalRuntimePackages.flatMap((name) => [name, `${name}/*`]);

function isInsideDir(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

// Keep vendored builds reproducible between the repo tree (which has a parent
// root node_modules) and clean temp staging builds in check:vendor: optional
// CJS requires like debug's `supports-color` must never resolve from outside
// vendor/dsh-im/node_modules.
const isolatePackageNodeModules = {
  name: 'dsh-im-isolate-package-node-modules',
  setup(b) {
    b.onResolve({ filter: /^[^./\\]/ }, async (args) => {
      if (args.pluginData?.isolated || args.path.startsWith('node:')) return null;
      const result = await b.resolve(args.path, {
        importer: args.importer,
        kind: args.kind,
        resolveDir: args.resolveDir,
        pluginData: { isolated: true },
      });
      if (result.errors.length > 0) return null;
      if (result.path && !result.external
        && !isInsideDir(packageRoot, result.path)
        && !isInsideDir(sharedSiblingRoot, result.path)) {
        return { path: args.path, external: true };
      }
      return result;
    });
  },
};

const channelNames = [
  'feishu',
  'weixin',
  'dingtalk',
  'wecom',
  'qq',
  'slack',
  'telegram',
  'discord',
  'whatsapp',
  'office',
];

const entryPoints = {
  index: resolve(sourceDirectory, 'index.mjs'),
  ...Object.fromEntries(
    channelNames.map((channel) => [`channels/${channel}`, resolve(sourceDirectory, `channels/${channel}/index.mjs`)]),
  ),
};

await rm(channelsOutdir, { recursive: true, force: true });
await rm(chunksOutdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await build({
  absWorkingDir: packageRoot,
  preserveSymlinks: true,
  entryPoints,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  mainFields: ['module', 'main'],
  external,
  plugins: [isolatePackageNodeModules, larkSdkHandshakePatch],
  outdir,
  chunkNames: 'chunks/[name]-[hash]',
  banner: {
    js: [
      "import { createRequire as __dshCreateRequire } from 'node:module';",
      "import { dirname as __dshDirname } from 'node:path';",
      "import { fileURLToPath as __dshFileURLToPath } from 'node:url';",
      'const require = __dshCreateRequire(import.meta.url);',
      'const __filename = __dshFileURLToPath(import.meta.url);',
      'const __dirname = __dshDirname(__filename);',
    ].join('\n'),
  },
  sourcemap: false,
  minify: true,
  legalComments: 'eof',
});

console.log(`Wrote ${outputPath} and ${channelNames.length} lazy channel chunks`);
