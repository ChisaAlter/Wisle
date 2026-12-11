import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar')
const {
  findForbiddenAsarQaEntries,
  assertAppAsarExcludesSourceQa,
} = require('./check-app-asar-qa.js')

test('findForbiddenAsarQaEntries flags tools/desktop-qa and legacy source-only QA files while allowing packaged smoke', () => {
  const clean = [
    '/package.json',
    '/src/main/index.js',
    '/src/main/qa-gate.js',
    '/src/main/packaged-p0.js',
    '/src/main/smoke/index.js',
    '/src/main/smoke/source-qa.js',
    '/src/main/smoke/macos-chrome.js',
  ]
  assert.deepEqual(findForbiddenAsarQaEntries(clean), [])

  const dirty = [
    ...clean,
    '/tools/desktop-qa/core/index.js',
    '/tools/desktop-qa/suites/release-ui/index.js',
    '/src/main/release-ui-walk.js',
    '/src/main/appendix-a-qa.js',
    '/src/main/composer-official-qa.js',
    '/src/main/remote-gate-qa.js',
    '/src/main/shell-p0-qa.js',
  ]
  assert.deepEqual(findForbiddenAsarQaEntries(dirty), [
    'tools/desktop-qa/core/index.js',
    'tools/desktop-qa/suites/release-ui/index.js',
    'src/main/release-ui-walk.js',
    'src/main/appendix-a-qa.js',
    'src/main/composer-official-qa.js',
    'src/main/remote-gate-qa.js',
    'src/main/shell-p0-qa.js',
  ])
})

test('assertAppAsarExcludesSourceQa passes on a clean app.asar and fails when tools/desktop-qa is packaged', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-asar-qa-'))
  try {
    const cleanDir = path.join(tmp, 'clean-app')
    fs.mkdirSync(path.join(cleanDir, 'src', 'main', 'smoke'), { recursive: true })
    fs.writeFileSync(path.join(cleanDir, 'package.json'), '{"name":"wisle"}\n')
    fs.writeFileSync(path.join(cleanDir, 'src', 'main', 'qa-gate.js'), "'use strict';\n")
    fs.writeFileSync(path.join(cleanDir, 'src', 'main', 'packaged-p0.js'), "'use strict';\n")
    fs.writeFileSync(path.join(cleanDir, 'src', 'main', 'smoke', 'index.js'), "'use strict';\n")
    const cleanAsar = path.join(tmp, 'clean.asar')
    await createPackage(cleanDir, cleanAsar)
    const cleanRes = assertAppAsarExcludesSourceQa(cleanAsar)
    assert.ok(cleanRes.checked >= 4)

    const dirtyDir = path.join(tmp, 'dirty-app')
    fs.mkdirSync(path.join(dirtyDir, 'tools', 'desktop-qa', 'core'), { recursive: true })
    fs.writeFileSync(path.join(dirtyDir, 'tools', 'desktop-qa', 'core', 'index.js'), "'use strict';\n")
    const dirtyAsar = path.join(tmp, 'dirty.asar')
    await createPackage(dirtyDir, dirtyAsar)
    assert.throws(
      () => assertAppAsarExcludesSourceQa(dirtyAsar),
      /tools\/desktop-qa/,
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
