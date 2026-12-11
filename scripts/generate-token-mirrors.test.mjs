import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import {
  auditSemanticParity,
  generateTokenMirrors,
  loadConfig,
  parseDesignPlatformCss,
} from './generate-token-mirrors.mjs';
import { checkGeneratedArtifacts, registryPath, repoRoot } from './check-generated.mjs';

test('parseDesignPlatformCss extracts :root, light body, and dark body[data-ds-dark-theme] tokens', () => {
  const config = loadConfig(repoRoot);
  const css = fs.readFileSync(path.join(repoRoot, config.source), 'utf8');
  const parsed = parseDesignPlatformCss(css);

  assert.equal(parsed.root.get('--dsw-static-deepseek-500'), 'rgb(47, 107, 255)');
  assert.equal(parsed.light.get('--dsw-alias-glass-opacity'), '40%');
  assert.equal(parsed.dark.get('--dsw-alias-glass-opacity'), '40%');
  assert.equal(parsed.light.get('--dsw-alias-button-info-hover'), '#225be6');
  assert.equal(parsed.dark.get('--dsw-alias-toast-label'), '#f4f6fa');
});

test('generateTokenMirrors matches all three committed mirrors deterministically in under 2s', () => {
  const start = performance.now();
  const { outputs } = generateTokenMirrors(repoRoot, { write: false });
  const elapsedMs = performance.now() - start;

  assert.equal(outputs.length, 3);
  assert.ok(elapsedMs < 2000, `expected generation under 2000ms, took ${elapsedMs.toFixed(1)}ms`);

  for (const { output, content } of outputs) {
    const committed = fs.readFileSync(path.join(repoRoot, output), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(committed, content, `${output} does not match deterministic generator output`);
    assert.match(content, /AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY/);
    assert.match(content, /npm run generate:tokens/);
  }
});

test('generated mirrors resolve known non-optical drift and preserve target contracts', () => {
  const desktop = fs.readFileSync(path.join(repoRoot, 'src/shared/dsh-webui-tokens.css'), 'utf8');
  const mobile = fs.readFileSync(path.join(repoRoot, 'mobile/web/tokens.css'), 'utf8');
  const genui = fs.readFileSync(
    path.join(repoRoot, 'src/whale-ui/genui/client/artifact/standalone-theme.ts'),
    'utf8',
  );

  // Desktop dark toast label fixed
  assert.match(desktop, /html\[data-ds-dark-theme\][\s\S]*--dsw-alias-toast-label:\s*rgb\(244, 246, 250\);/);
  // Mobile light button/diff drift fixed + WebView rgba() fallback & @supports preserved
  assert.match(mobile, /:root\s*\{[\s\S]*--dsw-alias-button-info-hover:\s*rgb\(34, 91, 230\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsw-alias-button-floating-hover:\s*rgb\(239, 241, 245\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsw-alias-code-diff-added:\s*rgb\(34 197 94 \/ 8%\);/);
  assert.match(mobile, /--dsw-specific-input-major:\s*rgba\(255, 255, 255, 0\.8\);/);
  assert.match(mobile, /@supports \(color: color-mix\(in srgb, currentColor, transparent\)\)/);
  // GenUI light caption & dark switch-thumb fixed + STANDALONE_THEME_CSS & #genui-root preserved
  assert.match(genui, /export const STANDALONE_THEME_CSS = `/);
  assert.match(genui, /:root\s*\{[\s\S]*--dsw-alias-label-caption:\s*rgb\(141, 150, 166\);/);
  assert.match(genui, /body\[data-ds-dark-theme\]\s*\{[\s\S]*--dsw-alias-switch-thumb:\s*rgb\(136, 144, 160\);/);
  assert.match(genui, /#genui-root\s*\{/);
});

test('auditSemanticParity reports zero unallowlisted mismatches and rejects planted drift', async () => {
  assert.deepEqual(auditSemanticParity(repoRoot), []);

  await withOwnedTempDir('token-mirrors-parity-', async (tmp) => {
    const config = loadConfig(repoRoot);
    const copyRel = [
      'scripts/token-mirrors.config.json',
      config.source,
      ...Object.values(config.targets).map((t) => t.output),
    ];
    for (const rel of copyRel) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, rel), dst);
    }
    assert.deepEqual(auditSemanticParity(tmp), []);

    // Plant unallowlisted drift in mobile/web/tokens.css
    const mobilePath = path.join(tmp, 'mobile/web/tokens.css');
    const mutated = fs.readFileSync(mobilePath, 'utf8').replace(
      '--dsw-alias-button-info-hover: rgb(34, 91, 230);',
      '--dsw-alias-button-info-hover: rgb(1, 2, 3);',
    );
    fs.writeFileSync(mobilePath, mutated, 'utf8');

    const mismatches = auditSemanticParity(tmp);
    assert.equal(mismatches.length, 1);
    assert.match(mismatches[0], /mobile light --dsw-alias-button-info-hover/);
  });
});

test('checkGeneratedArtifacts fails with rebuild command when design-platform.css or a mirror drifts', async () => {
  await withOwnedTempDir('token-mirrors-rebuild-', async (tmp) => {
    const config = loadConfig(repoRoot);
    const registry = JSON.parse(fs.readFileSync(registryPath(repoRoot), 'utf8'));
    const tokenEntry = registry.artifacts['token-mirrors'];
    assert.ok(tokenEntry, 'token-mirrors must be registered in scripts/generated-artifacts.json');

    const filesToCopy = [
      ...tokenEntry.rebuild.inputs,
      ...tokenEntry.rebuild.outputs,
    ];
    for (const rel of filesToCopy) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, rel), dst);
    }
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.writeFileSync(
      registryPath(tmp),
      `${JSON.stringify({ version: 1, artifacts: { 'token-mirrors': tokenEntry } }, null, 2)}\n`,
    );
    const gitInit = spawnSync('git', ['init', '-q'], { cwd: tmp, encoding: 'utf8', windowsHide: true });
    assert.equal(gitInit.status, 0);
    const gitAdd = spawnSync('git', ['add', '-A'], { cwd: tmp, encoding: 'utf8', windowsHide: true });
    assert.equal(gitAdd.status, 0);

    // Clean state passes
    assert.deepEqual(await checkGeneratedArtifacts(tmp), []);

    // Hand-edit one mirror -> fails with rebuild command
    const mobilePath = path.join(tmp, 'mobile/web/tokens.css');
    const origMobile = fs.readFileSync(mobilePath, 'utf8');
    fs.writeFileSync(mobilePath, `${origMobile}/* hand edit */\n`, 'utf8');
    let problems = await checkGeneratedArtifacts(tmp);
    assert.ok(problems.some((p) => p.includes('mobile/web/tokens.css')));
    assert.ok(problems.some((p) => p.includes('npm run generate:tokens')));
    fs.writeFileSync(mobilePath, origMobile, 'utf8');

    // Edit upstream design-platform.css without regenerating -> fails with rebuild command
    const dpPath = path.join(tmp, config.source);
    const origDp = fs.readFileSync(dpPath, 'utf8');
    fs.writeFileSync(
      dpPath,
      origDp.replace('--dsw-alias-button-info-hover: #225be6;', '--dsw-alias-button-info-hover: #123456;'),
      'utf8',
    );
    problems = await checkGeneratedArtifacts(tmp);
    assert.ok(problems.some((p) => p.includes('does not match a clean rebuild')));
    assert.ok(problems.some((p) => p.includes('npm run generate:tokens')));
  });
});
