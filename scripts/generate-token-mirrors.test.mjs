import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import {
  auditSemanticParity,
  formatPaletteColorCss,
  formatPaletteColorKotlin,
  generateTokenMirrors,
  loadConfig,
  parseDesignPlatformCss,
} from './generate-token-mirrors.mjs';
import { checkGeneratedArtifacts, registryPath, repoRoot } from './check-generated.mjs';

test('parseDesignPlatformCss extracts :root, light body, and dark body[data-ds-dark-theme] tokens', () => {
  const config = loadConfig(repoRoot);
  const css = fs.readFileSync(path.join(repoRoot, config.source), 'utf8');
  const parsed = parseDesignPlatformCss(css);

  assert.equal(parsed.root.get('--dsw-static-deepseek-500'), 'rgb(65, 118, 230)');
  assert.equal(parsed.light.get('--dsw-alias-glass-opacity'), '40%');
  assert.equal(parsed.dark.get('--dsw-alias-glass-opacity'), '40%');
  assert.equal(parsed.light.get('--dsw-alias-button-info-hover'), 'var(--dsw-static-deepseek-400)');
  assert.equal(parsed.dark.get('--dsw-alias-toast-label'), 'var(--dsw-static-neutral-bluish-00)');
});

test('generateTokenMirrors matches all four committed mirrors deterministically in under 2s', () => {
  const start = performance.now();
  const { outputs } = generateTokenMirrors(repoRoot, { write: false });
  const elapsedMs = performance.now() - start;

  assert.equal(outputs.length, 4);
  assert.ok(elapsedMs < 2000, `expected generation under 2000ms, took ${elapsedMs.toFixed(1)}ms`);

  for (const { output, content } of outputs) {
    const committed = fs.readFileSync(path.join(repoRoot, output), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(committed, content, `${output} does not match deterministic generator output`);
    assert.match(content, /AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY/);
    assert.match(content, /npm run generate:tokens/);
  }
});

test('palette color formatters emit lossless Kotlin Color literals and CSS values', () => {
  assert.equal(formatPaletteColorCss('#FAF9F5'), 'rgb(250, 249, 245)');
  assert.equal(formatPaletteColorKotlin('#FAF9F5'), 'Color(0xFFFAF9F5)');
  assert.equal(formatPaletteColorCss({ r: 26, g: 25, b: 23, a: '0x14' }), 'rgba(26, 25, 23, 0.078)');
  assert.equal(formatPaletteColorKotlin({ r: 26, g: 25, b: 23, a: '0x14' }), 'Color(26, 25, 23, 0x14)');
  assert.equal(formatPaletteColorCss({ hex: '#C96442', alpha: 0.13 }), 'rgba(201, 100, 66, 0.13)');
  assert.equal(formatPaletteColorKotlin({ hex: '#C96442', alpha: 0.13 }), 'Color(0xFFC96442).copy(alpha = 0.13f)');
  assert.equal(formatPaletteColorCss('rgb(65, 118, 230)'), 'rgb(65, 118, 230)');
  assert.equal(formatPaletteColorKotlin('rgb(65, 118, 230)'), 'Color(65, 118, 230)');
});

test('generated mirrors resolve known non-optical drift and default mobile/Android to canonical DSH with opt-in Scheme A', () => {
  const desktop = fs.readFileSync(path.join(repoRoot, 'src/shared/dsh-webui-tokens.css'), 'utf8');
  const mobile = fs.readFileSync(path.join(repoRoot, 'mobile/web/tokens.css'), 'utf8');
  const android = fs.readFileSync(
    path.join(
      repoRoot,
      'mobile/android/app/src/main/java/ai/deepseek/harness/mobile/ui/theme/DshGeneratedTokens.kt',
    ),
    'utf8',
  );
  const genui = fs.readFileSync(
    path.join(repoRoot, 'src/whale-ui/genui/client/artifact/standalone-theme.ts'),
    'utf8',
  );

  // Desktop 4px/8px space scale + dark toast label fixed
  assert.match(desktop, /:root\s*\{[\s\S]*--dsw-space-1:\s*4px;/);
  assert.match(desktop, /:root\s*\{[\s\S]*--dsw-space-2:\s*8px;/);
  assert.match(desktop, /html\[data-ds-dark-theme\][\s\S]*--dsw-alias-toast-label:\s*rgb\(255, 255, 255\);/);
  // Mobile Web defaults to canonical DSH Light & Dark + @supports preserved
  assert.match(mobile, /:root\s*\{[\s\S]*--dsw-alias-bg-base:\s*rgb\(255, 255, 255\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-accent:\s*rgb\(65, 118, 230\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-accent-soft:\s*rgba\(65, 118, 230, 0\.1\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-sidebar-fill:\s*rgb\(249, 250, 251\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-composer-surface:\s*rgb\(255, 255, 255\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-top-rim:\s*rgba\(255, 255, 255, 0\.902\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-new-session-fill:\s*rgb\(255, 255, 255\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-selector-fill:\s*rgb\(245, 246, 247\);/);
  assert.match(mobile, /:root\s*\{[\s\S]*--dsh-card-fill:\s*rgb\(255, 255, 255\);/);
  assert.match(mobile, /html\[data-ds-dark-theme\][\s\S]*--dsw-alias-bg-base:\s*rgb\(21, 21, 23\);/);
  assert.match(mobile, /html\[data-ds-dark-theme\][\s\S]*--dsh-sidebar-fill:\s*rgb\(27, 27, 28\);/);
  assert.match(mobile, /html\[data-ds-dark-theme\][\s\S]*--dsh-accent:\s*rgb\(122, 170, 255\);/);
  assert.match(mobile, /html\[data-ds-dark-theme\][\s\S]*--dsh-card-fill:\s*rgb\(44, 44, 46\);/);
  assert.match(mobile, /--dsw-specific-input-major:\s*rgba\(255, 255, 255, 0\.902\);/);
  assert.match(mobile, /@supports \(color: color-mix\(in srgb, currentColor, transparent\)\)/);
  // Opt-in Scheme A Warm Paper / Warm Charcoal strictly scoped to [data-dsh-theme='claude']
  assert.match(mobile, /html\[data-dsh-theme='claude'\]\s*\{[\s\S]*--dsw-alias-bg-base:\s*rgb\(250, 249, 245\);/);
  assert.match(mobile, /html\[data-dsh-theme='claude'\]\s*\{[\s\S]*--dsh-accent:\s*rgb\(201, 100, 66\);/);
  assert.match(mobile, /html\[data-dsh-theme='claude'\]\[data-ds-dark-theme\][\s\S]*--dsw-alias-bg-base:\s*rgb\(30, 29, 27\);/);
  // Android generated Kotlin object defaults to DSH Light/Dark and preserves opt-in SchemeALight/SchemeADark
  assert.match(android, /object DshGeneratedTokens \{/);
  assert.match(android, /object Light \{[\s\S]*val bgBase: Color = Color\(0xFFFFFFFF\)[\s\S]*val accent: Color = Color\(0xFF4176E6\)/);
  assert.match(android, /object Dark \{[\s\S]*val bgBase: Color = Color\(0xFF151517\)[\s\S]*val accent: Color = Color\(0xFF7AAAFF\)/);
  assert.match(android, /object SchemeALight \{[\s\S]*val bgBase: Color = Color\(0xFFFAF9F5\)[\s\S]*val accent: Color = Color\(0xFFC96442\)/);
  assert.match(android, /object SchemeADark \{[\s\S]*val bgBase: Color = Color\(0xFF1E1D1B\)[\s\S]*val accent: Color = Color\(0xFFDA7756\)/);
  // GenUI light caption & dark switch-thumb fixed + STANDALONE_THEME_CSS & #genui-root preserved
  assert.match(genui, /export const STANDALONE_THEME_CSS = `/);
  assert.match(genui, /:root\s*\{[\s\S]*--dsw-alias-label-caption:\s*rgb\(173, 178, 184\);/);
  assert.match(genui, /body\[data-ds-dark-theme\]\s*\{[\s\S]*--dsw-alias-switch-thumb:\s*rgb\(173, 178, 184\);/);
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
    const origMobile = fs.readFileSync(mobilePath, 'utf8');
    fs.writeFileSync(
      mobilePath,
      origMobile.replace(
        '--dsw-alias-label-dimmed: rgb(225, 229, 238);',
        '--dsw-alias-label-dimmed: rgb(1, 2, 3);',
      ),
      'utf8',
    );

    let mismatches = auditSemanticParity(tmp);
    assert.equal(mismatches.length, 1);
    assert.match(mismatches[0], /mobile light --dsw-alias-label-dimmed/);
    fs.writeFileSync(mobilePath, origMobile, 'utf8');

    // Plant drift in Android DshGeneratedTokens.kt
    const androidRel = config.targets.android.output;
    const androidPath = path.join(tmp, androidRel);
    const origAndroid = fs.readFileSync(androidPath, 'utf8');
    fs.writeFileSync(
      androidPath,
      origAndroid.replace('Color(0xFFFFFFFF)', 'Color(0xFF000000)'),
      'utf8',
    );

    mismatches = auditSemanticParity(tmp);
    assert.equal(mismatches.length, 1);
    assert.match(mismatches[0], /android.*DshGeneratedTokens\.kt/);
  });
});

test('checkGeneratedArtifacts fails with rebuild command when design-platform.css or any mirror drifts', async () => {
  await withOwnedTempDir('token-mirrors-rebuild-', async (tmp) => {
    const config = loadConfig(repoRoot);
    const registry = JSON.parse(fs.readFileSync(registryPath(repoRoot), 'utf8'));
    const tokenEntry = registry.artifacts['token-mirrors'];
    assert.ok(tokenEntry, 'token-mirrors must be registered in scripts/generated-artifacts.json');

    const filesToCopy = new Set([
      ...tokenEntry.rebuild.inputs,
      ...tokenEntry.rebuild.outputs,
      ...Object.values(config.targets).map((t) => t.output),
    ]);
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

    // Hand-edit one CSS mirror -> fails with rebuild command
    const mobilePath = path.join(tmp, 'mobile/web/tokens.css');
    const origMobile = fs.readFileSync(mobilePath, 'utf8');
    fs.writeFileSync(mobilePath, `${origMobile}/* hand edit */\n`, 'utf8');
    let problems = await checkGeneratedArtifacts(tmp);
    assert.ok(problems.some((p) => p.includes('mobile/web/tokens.css')));
    assert.ok(problems.some((p) => p.includes('npm run generate:tokens')));
    fs.writeFileSync(mobilePath, origMobile, 'utf8');

    // Hand-edit Android Kotlin mirror -> fails with rebuild command
    const androidRel = config.targets.android.output;
    const androidPath = path.join(tmp, androidRel);
    const origAndroid = fs.readFileSync(androidPath, 'utf8');
    fs.writeFileSync(androidPath, `${origAndroid}// hand edit\n`, 'utf8');
    problems = await checkGeneratedArtifacts(tmp);
    assert.ok(problems.some((p) => p.includes('DshGeneratedTokens.kt')));
    assert.ok(problems.some((p) => p.includes('npm run generate:tokens')));
    fs.writeFileSync(androidPath, origAndroid, 'utf8');

    // Edit upstream design-platform.css without regenerating -> fails with rebuild command
    const dpPath = path.join(tmp, config.source);
    const origDp = fs.readFileSync(dpPath, 'utf8');
    fs.writeFileSync(
      dpPath,
      origDp.replace('--dsw-static-deepseek-400: rgb(122, 170, 255);', '--dsw-static-deepseek-400: rgb(18, 52, 86);'),
      'utf8',
    );
    problems = await checkGeneratedArtifacts(tmp);
    assert.ok(problems.some((p) => p.includes('does not match a clean rebuild')));
    assert.ok(problems.some((p) => p.includes('npm run generate:tokens')));
  });
});
