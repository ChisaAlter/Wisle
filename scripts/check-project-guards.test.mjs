import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, sanitizeRendererKnipConfig } from './check-project-guards.mjs';
import { repoRoot } from './lib/gate.mjs';
import { makeFixture } from './lib/fixture.mjs';

test('compliant project-guard layout and real repository pass cleanly', async (t) => {
  const root = makeFixture(t, {
    '.cursor/rules/window-product.mdc': '---\nglobs: src/main/window*\nalwaysApply: false\n---\n[card](../../docs/features/window.md)\n',
    'docs/features/window.md': '# Window\n',
    'knip.json': '{\n  // entry list\n  "entry": ["src/renderer/{launcher,boot}.js", "src/renderer/welcome/**"]\n}\n',
    'src/renderer/launcher.html': '<script src="../shared/dom.js"></script><script src="launcher.js"></script>\n',
    'src/renderer/welcome.html': '<script src="welcome/welcome.js"></script>\n',
  });
  assert.deepEqual(await collect(root), []);
  assert.deepEqual(await collect(repoRoot()), []);
});

test('feature cursor rule with alwaysApply: true or dead link fails across YAML forms while multiline strings pass', async (t) => {
  const root = makeFixture(t, {
    '.cursor/rules/quoted.mdc': '---\n"alwaysApply": true # global comment\n---\n',
    '.cursor/rules/build-storage.mdc': '---\nalwaysApply: true # kept with comment\n---\n',
    '.cursor/rules/dsh-home-product.mdc': '---\nalwaysApply: true\n---\n[missing](../../docs/features/gone.md)\n',
    '.cursor/rules/doc-example.mdc': '---\nalwaysApply: false\n---\n```yaml\nalwaysApply: true\n```\n',
    '.cursor/rules/unclosed.mdc': '---\nalwaysApply: true\nBody without closing delimiter\n',
    '.cursor/rules/empty.mdc': '---\n---\nBody with thematic break:\nalwaysApply: true\n---\n',
    '.cursor/rules/block-scalar.mdc': '---\ndescription: |\n  Example:\n  alwaysApply: true\nalwaysApply: false\n---\n',
    '.cursor/rules/multiline-dq.mdc': '---\ndescription: "line1\n  alwaysApply: true"\nalwaysApply: false\n---\n',
    '.cursor/rules/multiline-sq.mdc': "---\ndescription: 'line1\n  alwaysApply: true'\nalwaysApply: false\n---\n",
    '.cursor/rules/flow.mdc': '---\n{ alwaysApply: true } # scope\n---\nFlow mapping rule\n',
    '.cursor/rules/flow-leading-comment.mdc': '---\n# scope\n{ alwaysApply: true }\n---\nLeading comment before flow\n',
    '.cursor/rules/flow-inline-comment.mdc': '---\n{ a: 1,\n# comment with , }\nalwaysApply: true }\n---\nInline comment inside flow\n',
    '.cursor/rules/flow-quoted-hash.mdc': "---\n{ note: 'it''s } , # ok', extra: \"x # } ,\", alwaysApply: true }\n---\nQuoted special chars in flow\n",
    '.cursor/rules/flow-apostrophe.mdc': "---\n{description: Don't load other rules, alwaysApply: true}\n---\nApostrophe in plain flow scalar\n",
    '.cursor/rules/flow-rock.mdc': "---\n{description: rock 'n roll, alwaysApply: true}\n---\nMid-phrase apostrophe in flow\n",
    '.cursor/rules/flow-url-apos.mdc': "---\n{url: https://a.b/c'd, alwaysApply: true}\n---\nApostrophe after colon inside URL\n",
    '.cursor/rules/flow-url-query-apos.mdc': "---\n{description: https://a.b/?'q, alwaysApply: true}\n---\nQuestion mark + apostrophe in URL plain scalar\n",
    '.cursor/rules/flow-apostrophe-false.mdc': "---\n{description: Don't load, alwaysApply: false}\n---\nExplicit false stays clean\n",
    '.cursor/rules/case-true.mdc': '---\nalwaysApply: True\n---\nYAML 1.2 True literal\n',
    '.cursor/rules/indented.mdc': '---\n  alwaysApply: true\n---\nIndented root mapping\n',
    '.cursor/rules/duplicate-key.mdc': '---\nalwaysApply: true\nalwaysApply: false\n---\n',
    '.cursor/rules/malformed.mdc': '---\nalwaysApply: [unclosed\n---\n',
    '.cursor/rules/bom-crlf.mdc': '\uFEFF---\r\nalwaysApply: true\r\n---\r\nBOM + CRLF rule\r\n',
  });
  const out = (await collect(root)).join('\n');
  assert.match(out, /quoted\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /build-storage\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /dsh-home-product\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /dead link \.\.\/\.\.\/docs\/features\/gone\.md/);
  assert.match(out, /flow\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-leading-comment\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-inline-comment\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-quoted-hash\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-apostrophe\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-rock\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-url-apos\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /flow-url-query-apos\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /case-true\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /indented\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.match(out, /duplicate-key\.mdc: invalid YAML frontmatter/);
  assert.match(out, /malformed\.mdc: invalid YAML frontmatter/);
  assert.match(out, /bom-crlf\.mdc: feature cursor rule must not set alwaysApply: true/);
  assert.doesNotMatch(out, /doc-example\.mdc/);
  assert.doesNotMatch(out, /unclosed\.mdc/);
  assert.doesNotMatch(out, /empty\.mdc/);
  assert.doesNotMatch(out, /block-scalar\.mdc/);
  assert.doesNotMatch(out, /multiline-dq\.mdc/);
  assert.doesNotMatch(out, /multiline-sq\.mdc/);
  assert.doesNotMatch(out, /flow-apostrophe-false\.mdc/);
});

test('renderer script tags match real knip.json semantics across globs, path normalization, HTML parsing, and errors', async (t) => {
  const complexHtmlAndExtglob = makeFixture(t, {
    'knip.json': '{\n  // trailing comma + ./ prefix + char class + extglob + negation + prod ! match real knip\n  "entry": ["./src/renderer/@(launcher-home|pet-live2d).js!", "src/renderer/!(launcher-excluded)-safe.js", "src/renderer/launcher-[^z]*.js", "!src/renderer/launcher-excluded.js",],\n}\n',
    'src/renderer/launcher.html': [
      '<script data-src="note src=\'allowed.js\'" src="missing-with-fake-attr.js"></script>',
      '<script title="a>b" src="launcher-home.js"></script>',
      '<script data-meta=">" src="pet-live2d.js"></script>',
      '<script src="launcher-ok-safe.js"></script>',
      '<script>const tpl = \'<script src="fake-inline-string.js">\'; const marker = "<!--";</script><script src="missing-after-script-comment.js"></script><!-- Ordinary page comment -->',
      '<div title="<!-- status">Status</div><script src="after-attr-comment.js"></script>',
      '<renderer-compatibility_container title="<script src=ghost.js>"></renderer-compatibility_container><script src="after-long-tag.js"></script>',
      '<script src="real&#46;js"></script>',
      '<script src="semicolonless&#46js"></script>',
      '<script src=" trimmed-entity&#46;js "></script>',
      '<script src="tab&#9;.js"></script>',
      '<script src="pct&#37;2ejs"></script>',
      '<textarea><script src="inside-textarea.js"></script></textarea>',
      '<style>/* <!-- */\n.x { color: red; }</style><script src="after-style-comment.js"></script>',
      '<script src=child/missing-subpath.js></script>',
      '<script data-path=images/logo.svg src=child/unquoted-trailing-slash.js/></script>',
      '<script src="child/quoted-self-close.js"/></script>',
      '<script / src="child/after-stray-slash.js"></script>',
      '<script src="boot.js?v=1&copy=2"></script>',
      '<script src="boot&period;js"></script>',
      '<script src="boot&Period;js"></script>',
      '<script src=child/a\u00A0b.js></script>',
      '<script src="&fjlig;-worker.js"></script>',
      "<script src='missing-single.js'></script>",
      '<script src = "missing-spaced.js"></script>',
      '<script src=missing-unquoted.js></script>',
      '<script src="launcher-excluded.js"></script>',
      '<script src="launcher-excluded-safe.js"></script>',
      '<script src="launcher-/slash-trap.js"></script>',
      '<script src="/dom.js"></script>',
    ].join('\n'),
  });
  const complexOut = (await collect(complexHtmlAndExtglob)).join('\n');
  assert.match(complexOut, /missing-with-fake-attr\.js/);
  assert.match(complexOut, /missing-after-script-comment\.js/);
  assert.match(complexOut, /after-attr-comment\.js/);
  assert.match(complexOut, /after-long-tag\.js/);
  assert.match(complexOut, /real\.js/);
  assert.match(complexOut, /semicolonless\.js/);
  assert.match(complexOut, /trimmed-entity\.js/);
  assert.match(complexOut, /\(src\/renderer\/tab\.js\)/);
  assert.match(complexOut, /\(src\/renderer\/pct\.js\)/);
  assert.match(complexOut, /after-style-comment\.js/);
  assert.match(complexOut, /child\/missing-subpath\.js/);
  assert.doesNotMatch(complexOut, /child\/unquoted-trailing-slash\.js/);
  assert.match(complexOut, /child\/quoted-self-close\.js/);
  assert.match(complexOut, /child\/after-stray-slash\.js/);
  assert.match(complexOut, /src\/renderer\/boot\.js/);
  assert.match(complexOut, /src\/renderer\/child\/a\u00A0b\.js/);
  assert.match(complexOut, /\(src\/renderer\/fj-worker\.js\) is missing from knip\.json entry/);
  assert.doesNotMatch(complexOut, /boot&Period;js/);
  assert.match(complexOut, /missing-single\.js/);
  assert.match(complexOut, /missing-spaced\.js/);
  assert.match(complexOut, /missing-unquoted\.js/);
  assert.match(complexOut, /launcher-excluded\.js/);
  assert.match(complexOut, /launcher-\/slash-trap\.js/);
  assert.doesNotMatch(complexOut, /launcher-home\.js/);
  assert.doesNotMatch(complexOut, /pet-live2d\.js/);
  assert.doesNotMatch(complexOut, /launcher-ok-safe\.js/);
  assert.doesNotMatch(complexOut, /launcher-excluded-safe\.js/);
  assert.doesNotMatch(complexOut, /fake-inline-string\.js/);
  assert.doesNotMatch(complexOut, /ghost\.js/);
  assert.doesNotMatch(complexOut, /inside-textarea\.js/);
  assert.doesNotMatch(complexOut, /dom\.js/);

  const doubleSlashNeg = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/**/*.js", "!src/renderer//boot.js"] }\n',
    'src/renderer/launcher.html': '<script src="boot.js"></script><script src="ok.js"></script>\n',
  });
  const doubleSlashNegOut = (await collect(doubleSlashNeg)).join('\n');
  assert.match(doubleSlashNegOut, /boot\.js/);
  assert.doesNotMatch(doubleSlashNegOut, /ok\.js/);

  const doubleSlashPos = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer//boot.js"] }\n',
    'src/renderer/launcher.html': '<script src="boot.js"></script><script src="other.js"></script>\n',
  });
  const doubleSlashPosOut = (await collect(doubleSlashPos)).join('\n');
  assert.doesNotMatch(doubleSlashPosOut, /boot\.js/);
  assert.match(doubleSlashPosOut, /other\.js/);

  const bareGroupNeg = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/**/*.js", "!src/renderer/bo(o|a)t.js"] }\n',
    'src/renderer/launcher.html': '<script src="boot.js"></script><script src="ok.js"></script>\n',
  });
  const bareGroupOut = (await collect(bareGroupNeg)).join('\n');
  assert.match(bareGroupOut, /boot\.js/);
  assert.doesNotMatch(bareGroupOut, /ok\.js/);

  const posixClasses = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/[[:word:]]*.js", "src/renderer/-[[:punct:]]*.js"] }\n',
    'src/renderer/launcher.html': [
      '<script src="boot.js"></script>',
      '<script src="launcher.js"></script>',
      '<script src="_helper.js"></script>',
      '<script src="-bad.js"></script>',
      '<script src="-!ok.js"></script>',
      '<script src="-a.js"></script>',
    ].join('\n'),
  });
  const posixOut = (await collect(posixClasses)).join('\n');
  assert.doesNotMatch(posixOut, /boot\.js/);
  assert.doesNotMatch(posixOut, /launcher\.js/);
  assert.doesNotMatch(posixOut, /_helper\.js/);
  assert.doesNotMatch(posixOut, /-!ok\.js/);
  assert.match(posixOut, /-bad\.js/);
  assert.match(posixOut, /-a\.js/);

  const charClassCommaAndPercent = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/{boot,{[l,b]auncher,pet}}.js"] }\n',
    'src/renderer/launcher.html': [
      '<script src="boot&percnt;2ejs"></script>',
      '<script src="launcher.js"></script>',
      '<script src="bauncher.js"></script>',
      '<script src="pet.js"></script>',
      '<script src="cauncher.js"></script>',
      '<script src="missing&percnt;2ejs"></script>',
    ].join('\n'),
  });
  const charClassOut = (await collect(charClassCommaAndPercent)).join('\n');
  assert.doesNotMatch(charClassOut, /boot\.js/);
  assert.doesNotMatch(charClassOut, /launcher\.js/);
  assert.doesNotMatch(charClassOut, /bauncher\.js/);
  assert.doesNotMatch(charClassOut, /pet\.js/);
  assert.match(charClassOut, /cauncher\.js/);
  assert.match(charClassOut, /\(src\/renderer\/missing\.js\)/);

  const nestedExtglob = makeFixture(t, {
    'knip.json': '{ "entry": "src/renderer/@(!(launcher-home)|boot)*.js", "ignoreFiles": ["src/renderer/vendor-*.js"] }\n',
    'src/renderer/launcher.html': [
      '<script src="launcher-home.js"></script>',
      '<script src="boot.js"></script>',
      '<script src="other.js"></script>',
      '<script src="vendor-lib.js"></script>',
    ].join('\n'),
  });
  const nestedOut = (await collect(nestedExtglob)).join('\n');
  assert.match(nestedOut, /launcher-home\.js/);
  assert.doesNotMatch(nestedOut, /boot\.js/);
  assert.doesNotMatch(nestedOut, /other\.js/);
  assert.doesNotMatch(nestedOut, /vendor-lib\.js/);

  const negTestIgnore = makeFixture(t, {
    'knip.json': '{ "entry": [], "ignoreFiles": ["src/renderer/!(*.test).js"] }\n',
    'src/renderer/launcher.html': '<script src="a.testing.js"></script><script src="a.test.js"></script>\n',
  });
  const negTestOut = (await collect(negTestIgnore)).join('\n');
  assert.match(negTestOut, /a\.test\.js/);
  assert.doesNotMatch(negTestOut, /a\.testing\.js/);

  const segmentStarStar = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/w**.js"] }\n',
    'src/renderer/launcher.html': '<script src="welcome.js"></script><script src="welcome/welcome.js"></script>\n',
  });
  const segOut = (await collect(segmentStarStar)).join('\n');
  assert.match(segOut, /welcome\/welcome\.js/);
  assert.doesNotMatch(segOut, /\(src\/renderer\/welcome\.js\)/);

  const negBraceIgnore = makeFixture(t, {
    'knip.json': '{ "entry": [], "ignoreFiles": ["!src/renderer/{launcher,boot}.js"] }\n',
    'src/renderer/launcher.html': '<script src="launcher.js"></script><script src="boot.js"></script><script src="exempt-other.js"></script>\n',
  });
  const negBraceOut = (await collect(negBraceIgnore)).join('\n');
  assert.match(negBraceOut, /launcher\.js/);
  assert.match(negBraceOut, /boot\.js/);
  assert.doesNotMatch(negBraceOut, /exempt-other\.js/);

  const literalBangIgnore = makeFixture(t, {
    'knip.json': '{ "entry": "src/renderer/main.js", "ignoreFiles": ["src/renderer/literal.js!"] }\n',
    'src/renderer/launcher.html': '<script src="main.js"></script><script src="literal.js"></script>\n',
  });
  const bangOut = (await collect(literalBangIgnore)).join('\n');
  assert.match(bangOut, /literal\.js/);
  assert.doesNotMatch(bangOut, /main\.js/);

  const negEntryOnly = makeFixture(t, {
    'knip.json': '{ "entry": ["!src/renderer/boot.js"] }\n',
    'src/renderer/launcher.html': '<script src="other.js"></script>\n',
  });
  assert.match((await collect(negEntryOnly)).join('\n'), /other\.js/);

  const negIgnoreOnly = makeFixture(t, {
    'knip.json': '{ "entry": ["!src/renderer/boot.js"], "ignoreFiles": ["!src/renderer/kept.js"] }\n',
    'src/renderer/launcher.html': '<script src="kept.js"></script><script src="exempt-other.js"></script>\n',
  });
  const negIgnoreOut = (await collect(negIgnoreOnly)).join('\n');
  assert.match(negIgnoreOut, /kept\.js/);
  assert.doesNotMatch(negIgnoreOut, /exempt-other\.js/);

  const literalRange = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/demo-{1..3}.js"] }\n',
    'src/renderer/launcher.html': '<script src="demo-2.js"></script><script src="demo-4.js"></script>\n',
  });
  const rangeOut = (await collect(literalRange)).join('\n');
  assert.doesNotMatch(rangeOut, /demo-2\.js/);
  assert.match(rangeOut, /demo-4\.js/);

  const nestedBraceAndUrl = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/{boot,{launcher}}.js"] }\n',
    'src/renderer/launcher.html': '<script src="boot&#9;.js"></script><script src="boot&#37;2ejs"></script><script src="launcher.js"></script>\n',
  });
  const nestedUrlOut = (await collect(nestedBraceAndUrl)).join('\n');
  assert.doesNotMatch(nestedUrlOut, /boot\.js/);
  assert.match(nestedUrlOut, /launcher\.js/);

  const missingKnipPkg = makeFixture(t, { 'package.json': '{}\n' });
  assert.match((await collect(missingKnipPkg)).join('\n'), /knip\.json: knip\.json must exist/);
  const missingKnipRenderer = makeFixture(t, { 'src/renderer/launcher.html': '<script src="launcher.js"></script>\n' });
  assert.match((await collect(missingKnipRenderer)).join('\n'), /knip\.json: knip\.json must exist/);

  for (const badText of ['{ "entry": [1/*bad*/2] }\n', '{ "entry": [1, ,] }\n', '{ "entry": /* unclosed\n']) {
    const badJsonc = makeFixture(t, { 'knip.json': badText });
    assert.match((await collect(badJsonc)).join('\n'), /knip\.json: cannot parse knip\.json/);
  }

  const projectNegation = makeFixture(t, {
    'knip.json': '{ "entry": ["src/renderer/kept.js"], "project": ["src/**/*.js", "!src/renderer/boot.js"] }\n',
    'src/renderer/launcher.html': '<script src="kept.js"></script><script src="boot.js"></script>\n',
  });
  const projectNegOut = (await collect(projectNegation)).join('\n');
  assert.match(projectNegOut, /boot\.js/);
  assert.doesNotMatch(projectNegOut, /kept\.js/);

  for (const bypassCfg of [
    '{ "entry": ["src/renderer/kept.js"], "ignoreWorkspaces": ["src/renderer"] }\n',
    '{ "entry": ["src/renderer/kept.js"], "ignoreIssues": { "src/renderer/boot.js": ["files"] } }\n',
    '{ "entry": ["src/renderer/kept.js"], "rules": { "files": "off" } }\n',
    '{ "entry": ["src/renderer/kept.js"], "exclude": ["files"] }\n',
  ]) {
    const bypassFix = makeFixture(t, {
      'knip.json': bypassCfg,
      'src/renderer/launcher.html': '<script src="kept.js"></script><script src="boot.js"></script>\n',
    });
    const out = (await collect(bypassFix)).join('\n');
    assert.match(out, /boot\.js/, bypassCfg);
    assert.doesNotMatch(out, /kept\.js/, bypassCfg);
  }
});

test('knip root workspace entry shadows top-level entry while inheriting global ignores', async (t) => {
  const shadowed = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: ['src/renderer/legacy.js'],
      ignore: ['src/renderer/ignored-*.js'],
      workspaces: {
        '.': {
          entry: ['src/renderer/current.js'],
        },
      },
    }),
    'src/renderer/launcher.html': '<script src="legacy.js"></script><script src="current.js"></script><script src="ignored-ok.js"></script>\n',
  });
  const shadowedOut = (await collect(shadowed)).join('\n');
  assert.match(shadowedOut, /\(src\/renderer\/legacy\.js\) is missing from knip\.json entry/);
  assert.doesNotMatch(shadowedOut, /current\.js/);
  assert.doesNotMatch(shadowedOut, /ignored-ok\.js/);

  const emptyRootWs = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: ['src/renderer/legacy.js'],
      workspaces: { '.': {} },
    }),
    'src/renderer/launcher.html': '<script src="legacy.js"></script>\n',
  });
  assert.match((await collect(emptyRootWs)).join('\n'), /\(src\/renderer\/legacy\.js\) is missing from knip\.json entry/);

  const nonRootWsOnly = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: ['src/renderer/legacy.js'],
      workspaces: { mobile: {} },
    }),
    'src/renderer/launcher.html': '<script src="legacy.js"></script>\n',
  });
  assert.match((await collect(nonRootWsOnly)).join('\n'), /\(src\/renderer\/legacy\.js\) is missing from knip\.json entry/);

  const globRootWs = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: ['src/renderer/legacy.js'],
      workspaces: {
        '{.,mobile}': {
          entry: ['src/renderer/current.js'],
        },
      },
    }),
    'src/renderer/launcher.html': '<script src="legacy.js"></script><script src="current.js"></script>\n',
  });
  const globRootOut = (await collect(globRootWs)).join('\n');
  assert.match(globRootOut, /\(src\/renderer\/legacy\.js\) is missing from knip\.json entry/);
  assert.doesNotMatch(globRootOut, /current\.js/);

  const omittedVsEmpty = makeFixture(t, {
    'knip.json': JSON.stringify({ project: ['src/**/*.js'] }),
    'src/renderer/launcher.html': '<script src="other.js"></script>\n',
  });
  assert.match((await collect(omittedVsEmpty)).join('\n'), /\(src\/renderer\/other\.js\) is missing from knip\.json entry/);

  const explicitEmpty = makeFixture(t, {
    'knip.json': JSON.stringify({ entry: [] }),
    'src/renderer/launcher.html': '<script src="other.js"></script>\n',
  });
  assert.match((await collect(explicitEmpty)).join('\n'), /\(src\/renderer\/other\.js\) is missing from knip\.json entry/);
});

test('HTML5 attribute entity decoding handles numeric boundaries, WHATWG named refs, non-entities, and legacy rules', async (t) => {
  const fixture = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: [
        'src/renderer/a&Period;.js',
        'src/renderer/child/afj.js',
        'src/renderer/boot&copy=1.js',
        'src/renderer/boot©.js',
      ],
    }),
    'src/renderer/launcher.html': [
      '<script src="a&Period;.js"></script>',
      '<script src="child&#47;a&fjlig;.js"></script>',
      '<script src="boot&copy=1.js"></script>',
      '<script src="boot&copy.js"></script>',
      '<script src="child&#47;a&#63;b.js"></script>',
      '<script src="missing&Period;.js"></script>',
      '<script src="child&#47;missing&fjlig;.js"></script>',
    ].join('\n'),
  });
  const out = (await collect(fixture)).join('\n');
  assert.doesNotMatch(out, /a&Period;\.js/);
  assert.doesNotMatch(out, /child\/afj\.js/);
  assert.doesNotMatch(out, /boot&copy=1\.js/);
  assert.doesNotMatch(out, /boot©\.js/);
  assert.doesNotMatch(out, /child\/a/);
  assert.match(out, /\(src\/renderer\/missing&Period;\.js\) is missing from knip\.json entry/);
  assert.match(out, /\(src\/renderer\/child\/missingfj\.js\) is missing from knip\.json entry/);
});

test('cursor rule links use repo-root resolution and block cross-drive escapes consistently with verify-md-links', async (t) => {
  const root = makeFixture(t, {
    'docs/maintenance/README.md': '# Maintenance\n',
    '.cursor/rules/nav.mdc': '---\nalwaysApply: false\n---\n[Guide](/docs/maintenance/README.md) [Query](/docs/maintenance/README.md?raw=1) [Missing](/docs/missing.md) [Escape](/D%3A/outside.md)\n',
  });
  const out = (await collect(root)).join('\n');
  assert.doesNotMatch(out, /\/docs\/maintenance\/README\.md/);
  assert.match(out, /dead link \/docs\/missing\.md/);
  assert.match(out, /dead link \/D%3A\/outside\.md/);
});

test('renderer HTML rejects active <base> elements while ignoring non-active contexts', async (t) => {
  const rejected = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: ['src/renderer/ok.js'],
    }),
    'src/renderer/with-href.html': '<base href="./child/"><script src="ok.js"></script><script src="missing.js"></script>\n',
    'src/renderer/empty-href.html': '<base href=""><script src="ok.js"></script>\n',
    'src/renderer/external-href.html': '<base href="https://cdn.example.com/assets/"><script src="ok.js"></script>\n',
    'src/renderer/target-only.html': '<base target="_blank"><script src="ok.js"></script>\n',
    'src/renderer/uppercase.html': '<BASE HREF="x/">\n',
    'src/renderer/self-closing.html': '<base/>\n',
    'src/renderer/with-csp-none.html': [
      '<meta http-equiv="Content-Security-Policy" content="base-uri \'none\'">',
      '<base href="./sub/">',
      '<script src="ok.js"></script>',
    ].join('\n'),
    'src/renderer/after-template.html': '<template><base href="./inert/"></template><base href="./active/">\n',
  });
  const rejectedOut = (await collect(rejected)).join('\n');
  for (const file of [
    'with-href.html',
    'empty-href.html',
    'external-href.html',
    'target-only.html',
    'uppercase.html',
    'self-closing.html',
    'with-csp-none.html',
    'after-template.html',
  ]) {
    assert.match(rejectedOut, new RegExp(`src/renderer/${file}: renderer 页面禁止使用 <base>`));
  }
  assert.match(rejectedOut, /src\/renderer\/with-href\.html: renderer <script src="missing\.js"> \(src\/renderer\/missing\.js\) is missing from knip\.json entry/);
  assert.doesNotMatch(rejectedOut, /\(src\/renderer\/ok\.js\)/);

  const inert = makeFixture(t, {
    'knip.json': JSON.stringify({
      entry: ['src/renderer/local.js'],
    }),
    'src/renderer/launcher.html': [
      '<!-- <base href="./commented/"> -->',
      '<template><base href="./trap/"><script src="inert.js"></script></template>',
      '<template><template><base href="./nested1/"></template><base href="./nested2/"></template>',
      '<noscript><base href="./trap2/"><script src="inert2.js"></script></noscript>',
      '<script>const tag = \'<base href="./inline-script/">\';</script>',
      '<style>/* <base href="./inline-style/"> */</style>',
      '<textarea><base href="./inline-textarea/"></textarea>',
      '<title><base href="./inline-title/"></title>',
      '<div title="<base href=\'./in-attr/\'>"></div>',
      '<basefont size="3">',
      '<base-card></base-card>',
      '</base>',
      '<script src="local.js"></script>',
    ].join('\n'),
    'src/renderer/unclosed-comment.html': '<script src="local.js"></script><!-- <base href="./eof/">\n',
  });
  assert.deepEqual(await collect(inert), []);
});

test('renderer script guard rejects backslash traversal before temp stub creation and distinguishes omitted vs empty knip entry', async (t) => {
  const probeName = 'wisle-guard-escape-probe-never-created.js';
  const trav = makeFixture(t, {
    'knip.json': JSON.stringify({ entry: ['src/renderer/**/*.js'] }),
    'src/renderer/launcher.html': `<script src="foo%5c..%5c..%5c..%5c..%5c${probeName}"></script>\n`,
  });
  const travOut = (await collect(trav)).join('\n');
  assert.match(travOut, /missing from knip\.json entry/);
  assert.equal(existsSync(join(tmpdir(), probeName)), false);

  const omitted = sanitizeRendererKnipConfig({ project: ['src/**/*.js'] });
  assert.equal(Object.hasOwn(omitted, 'entry'), false);
  const emptyArr = sanitizeRendererKnipConfig({ entry: [] });
  assert.equal(Object.hasOwn(emptyArr, 'entry'), true);
  assert.deepEqual(emptyArr.entry, []);
});
