import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collect } from './verify-md-links.mjs'
import { makeFixture } from './lib/fixture.mjs'

test('resolving links and anchors pass across docs and cursor rules', (t) => {
  const root = makeFixture(t, {
    'README.md': '[Root](/docs/b.md#sec-2)\n',
    'docs/a.md': '# A\n\n[b](b.md#sec-2) and [self](#a) and [rootB](/docs/b.md#sec-2) and [notes](..notes.md)\n\n## sec 1\n',
    'docs/b.md': '# B\n\n## sec 2\n',
    'docs/..notes.md': '# Notes\n',
    '.cursor/rules/nav.mdc': '---\nalwaysApply: false\n---\n[a](../../docs/a.md#sec-1) [Guide](/docs/b.md#sec-2)\n',
  })
  assert.deepEqual(collect(root), [])
})

test('README navigation and picture sources use the same link checks as Markdown', (t) => {
  const root = makeFixture(t, {
    'README.zh-CN.md': [
      '## 从源码运行',
      '<a href="#从源码运行">源码</a> <a href="#旧标题">旧标题</a>',
      '<a href="README.md#missing">English</a>',
      '<picture>',
      '  <source media="(prefers-color-scheme: dark)"',
      '          srcset="docs/images/dark.png 1x, docs/images/dark-hd.png 2x">',
      "  <img src='docs/images/light.png' alt='工作台'>",
      '</picture>',
      '<img src="https://example.org/badge.svg">',
      '<!-- <img src="removed.png"> -->',
      '`<img src="example.png">`',
    ].join('\n'),
    'README.md': '# Wisle\n',
    'docs/images/dark.png': 'fixture',
  })
  const errors = collect(root)
  assert.equal(errors.length, 4)
  assert.match(errors.join('\n'), /dead same-file anchor #旧标题/)
  assert.match(errors.join('\n'), /dead anchor README\.md#missing/)
  assert.match(errors.join('\n'), /dead link docs\/images\/dark-hd\.png/)
  assert.match(errors.join('\n'), /dead link docs\/images\/light\.png/)
})

test('the vendor index owns its local module links', (t) => {
  const root = makeFixture(t, {
    'vendor/README.md': '[Module](dsh-cloud/README.md#usage) [Removed](../docs/history/old.md)',
    'vendor/dsh-cloud/README.md': '# Cloud\n\n## Usage\n',
  })
  assert.deepEqual(collect(root), ['vendor/README.md: dead link ../docs/history/old.md'])
})

test('cross-drive and encoded absolute escape links fail containment check', (t) => {
  const root = makeFixture(t, {
    'docs/a.md': [
      '[drive](/D%3A/outside.md)',
      '[driveRel](/D%3Aoutside.md)',
      '[unc](/%5C%5Cserver/share/a.md)',
      '[dbl](/%2Fetc/passwd)',
    ].join('\n'),
  })
  const v = collect(root).join('\n')
  assert.match(v, /dead link \/D%3A\/outside\.md/)
  assert.match(v, /dead link \/D%3Aoutside\.md/)
  assert.match(v, /dead link \/%5C%5Cserver\/share\/a\.md/)
  assert.match(v, /dead link \/%2Fetc\/passwd/)
})

test('dead links and dead anchors fail across all doc directories', (t) => {
  const root = makeFixture(t, {
    'docs/a.md': '# A\n\n[dead](gone.md) [deadRoot](/docs/missing.md) [anchor](b.md#nope) [self](#missing)\n',
    'docs/b.md': '# B\n',
    'docs/decisions/archived.md': '# Archived\n\n[broken](missing.md)\n',
  })
  const v = collect(root).join('\n')
  assert.match(v, /dead link gone\.md/)
  assert.match(v, /dead link \/docs\/missing\.md/)
  assert.match(v, /dead anchor b\.md#nope/)
  assert.match(v, /dead same-file anchor #missing/)
  assert.match(v, /docs\/decisions\/archived\.md: dead link missing\.md/)
})

test('links inside fenced code and comments are not checked', (t) => {
  const root = makeFixture(t, {
    'docs/a.md': '# A\n\n```markdown\n[x](y.md)\n```\n\n<!-- [z](w.md) -->\n',
  })
  assert.deepEqual(collect(root), [])
})

test('github, devin, tools/mobile-web-qa, and cursor rule dead links fail', (t) => {
  const bad = makeFixture(t, {
    '.github/pull_request_template.md': '[bad](../docs/maintenance/README.md)',
    '.devin/skills/dshd-checks/SKILL.md': '[dead](../../../docs/handbook/modules/missing.md)',
    'tools/mobile-web-qa/README.md': '[dead](../../docs/features/mobile-remote.md)',
    '.cursor/rules/broken.mdc': '[missing](../../docs/features/nope.md)',
  })
  const v = collect(bad).join('\n')
  assert.match(v, /\.github\/pull_request_template\.md: dead link/)
  assert.match(v, /\.devin\/skills\/dshd-checks\/SKILL\.md: dead link/)
  assert.match(v, /tools\/mobile-web-qa\/README\.md: dead link/)
  assert.match(v, /\.cursor\/rules\/broken\.mdc: dead link/)
})

test('vendor links into active host paths are validated while vendor-internal and retired host doc links are ignored', (t) => {
  const root = makeFixture(t, {
    'AGENTS.md': '# Wisle\n',
    'src/main/ok.js': '// ok\n',
    'vendor/dsh-remote/DESKTOP-FORK.md': [
      '[host-agents-ok](../../AGENTS.md)',
      '[host-src-ok](/src/main/ok.js)',
      '[host-src-dead](../../src/main/missing.js)',
      '[host-root-dead](/src/main/nope.js)',
      '[host-root-bad](/src/main/%ZZ.js)',
      '[host-enc-root-bad](%2fsrc/main/%ZZ.js)',
      '[mixed-bad](%2e%2e/%2e%2e/src/%ZZ.js)',
      '[retired-feature](../../docs/features/remote-workspace.md)',
      '[retired-maint](../../docs/maintenance/README.md)',
      '[vendor-bad](./%ZZ.md)',
      '[vendor-internal-dead](./does-not-exist.md)',
      '[self-anchor](#sec)',
    ].join('\n'),
    'vendor/deepseek-harness/.agents/skills/x/SKILL.md': [
      '[host-ok](../../../../../AGENTS.md)',
      '[upstream-typo](/dsh-session-projection/SKILLmd)',
      '[retired-skill](../../../../../.devin/skills/dshd-checks/SKILL.md)',
      '[retired-rule](../../../../../.cursor/rules/usage-stats-product.mdc)',
      '[retired-motion](../../../../../docs/motion.md)',
      '[bad-host](../../../../../src/%ZZ.js)',
      '[bad-vendor](./%ZZ.md)',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-chat/README.md': '[retired-whale-ui](../../../../../src/whale-ui/README.md)\n',
  })
  const v = collect(root).join('\n')
  assert.match(v, /vendor\/dsh-remote\/DESKTOP-FORK\.md: dead link \.\.\/\.\.\/src\/main\/missing\.js/)
  assert.match(v, /vendor\/dsh-remote\/DESKTOP-FORK\.md: dead link \/src\/main\/nope\.js/)
  assert.match(v, /vendor\/dsh-remote\/DESKTOP-FORK\.md: dead link \/src\/main\/%ZZ\.js/)
  assert.match(v, /vendor\/dsh-remote\/DESKTOP-FORK\.md: dead link %2fsrc\/main\/%ZZ\.js/)
  assert.match(v, /vendor\/dsh-remote\/DESKTOP-FORK\.md: dead link %2e%2e\/%2e%2e\/src\/%ZZ\.js/)
  assert.match(v, /vendor\/deepseek-harness\/\.agents\/skills\/x\/SKILL\.md: dead link \.\.\/\.\.\/\.\.\/\.\.\/\.\.\/src\/%ZZ\.js/)
  assert.doesNotMatch(v, /does-not-exist\.md/)
  assert.doesNotMatch(v, /dsh-session-projection/)
  assert.doesNotMatch(v, /remote-workspace\.md/)
  assert.doesNotMatch(v, /maintenance\/README\.md/)
  assert.doesNotMatch(v, /dshd-checks\/SKILL\.md/)
  assert.doesNotMatch(v, /usage-stats-product\.mdc/)
  assert.doesNotMatch(v, /docs\/motion\.md/)
  assert.doesNotMatch(v, /src\/whale-ui\/README\.md/)
  assert.doesNotMatch(v, /AGENTS\.md/)
  assert.doesNotMatch(v, /vendor-bad/)
  assert.doesNotMatch(v, /bad-vendor/)
})

test('query parameters, encoded extensions, and malformed percent fragments are handled safely', (t) => {
  const valid = makeFixture(t, {
    'docs/a.md': '# A\n\n[q](b.md?raw=1#sec-2) and [enc](/docs/b%2Emd#sec-2)\n',
    'docs/b.md': '# B\n\n## sec 2\n',
  })
  assert.deepEqual(collect(valid), [])

  const invalid = makeFixture(t, {
    'README.md': '# Top\n',
    'docs/a.md': '# A\n\n[selfBad](#%ZZ) [rootBad](/README.md#%ZZ) [encMissing](/docs/b%2Emd#missing)\n',
    'docs/b.md': '# B\n',
  })
  const v = collect(invalid).join('\n')
  assert.match(v, /docs\/a\.md: dead same-file anchor #%ZZ/)
  assert.match(v, /docs\/a\.md: dead anchor \/README\.md#%ZZ/)
  assert.match(v, /docs\/a\.md: dead anchor \/docs\/b%2Emd#missing/)
})

test('vendor/README.md relative links and fragment anchors are validated', (t) => {
  const valid = makeFixture(t, {
    'vendor/README.md': '# Vendor\n\nSee [runbook](deepseek-harness/DESKTOP-FORK.md#upstream-sync-steps).\n',
    'vendor/deepseek-harness/DESKTOP-FORK.md': '# Runbook\n\n## Upstream sync steps\n',
  })
  assert.deepEqual(collect(valid), [])

  const invalid = makeFixture(t, {
    'vendor/README.md': '# Vendor\n\n[dead](../docs/history/vendor-notes.md) [bad-anchor](deepseek-harness/DESKTOP-FORK.md#missing-section)\n',
    'vendor/deepseek-harness/DESKTOP-FORK.md': '# Runbook\n\n## Upstream sync steps\n',
  })
  const v = collect(invalid).join('\n')
  assert.match(v, /vendor\/README\.md: dead link \.\.\/docs\/history\/vendor-notes\.md/)
  assert.match(v, /vendor\/README\.md: dead anchor deepseek-harness\/DESKTOP-FORK\.md#missing-section/)
})
