import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const afterSign = require('./after-sign.cjs')
const afterAllArtifactBuild = require('./after-all-artifact-build.cjs')

test('resolveNotarizeCredentials supports App Store Connect API key and Apple ID modes', () => {
  assert.equal(afterSign.resolveNotarizeCredentials({}), null)
  assert.deepEqual(
    afterSign.resolveNotarizeCredentials({
      APPLE_API_KEY: '/tmp/AuthKey.p8',
      APPLE_API_KEY_ID: 'KEY123',
      APPLE_API_ISSUER: 'ISSUER456',
    }),
    { mode: 'api-key', keyPath: '/tmp/AuthKey.p8', keyId: 'KEY123', issuer: 'ISSUER456' },
  )
  assert.deepEqual(
    afterSign.resolveNotarizeCredentials({
      APPLE_ID: 'dev@example.com',
      APPLE_APP_SPECIFIC_PASSWORD: 'app-password',
      APPLE_TEAM_ID: 'TEAM789',
    }),
    { mode: 'apple-id', appleId: 'dev@example.com', password: 'app-password', teamId: 'TEAM789' },
  )
})

test('afterSign skips non-darwin or unconfigured local builds and fails closed when WISLE_REQUIRE_MAC_NOTARIZE=1', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wisle-after-sign-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const noopLog = { log: () => {} }

  const nonDarwin = await afterSign.notarizeAndVerifyApp(
    { electronPlatformName: 'win32', appOutDir: dir },
    { env: {}, logger: noopLog },
  )
  assert.equal(nonDarwin.skipped, true)
  assert.equal(nonDarwin.reason, 'non-darwin')

  const noCreds = await afterSign.notarizeAndVerifyApp(
    { electronPlatformName: 'darwin', appOutDir: dir },
    { env: {}, logger: noopLog },
  )
  assert.equal(noCreds.skipped, true)
  assert.equal(noCreds.reason, 'missing-credentials')

  await assert.rejects(
    afterSign.notarizeAndVerifyApp(
      { electronPlatformName: 'darwin', appOutDir: dir },
      { env: { WISLE_REQUIRE_MAC_NOTARIZE: '1' }, logger: noopLog },
    ),
    /credentials are missing/,
  )
})

test('afterSign verifies codesign, submits to notarytool, staples, and checks spctl in order', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wisle-after-sign-ok-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const appPath = path.join(dir, 'Wisle.app')
  mkdirSync(appPath)

  const calls = []
  const result = await afterSign.notarizeAndVerifyApp(
    {
      electronPlatformName: 'darwin',
      appOutDir: dir,
      packager: { appInfo: { productFilename: 'Wisle' } },
    },
    {
      env: {
        APPLE_API_KEY: '/tmp/key.p8',
        APPLE_API_KEY_ID: 'KEY1',
        APPLE_API_ISSUER: 'ISS1',
        WISLE_REQUIRE_MAC_NOTARIZE: '1',
      },
      logger: { log: () => {} },
      execFileSync: (cmd, args) => {
        calls.push([cmd, args])
        return 'ok'
      },
    },
  )
  assert.equal(result.skipped, false)
  assert.equal(result.mode, 'api-key')
  assert.deepEqual(
    calls.map(([cmd, args]) => [cmd, args[0], args[1]]),
    [
      ['codesign', '--verify', '--deep'],
      ['ditto', '-c', '-k'],
      ['xcrun', 'notarytool', 'submit'],
      ['xcrun', 'stapler', 'staple'],
      ['xcrun', 'stapler', 'validate'],
      ['spctl', '--assess', '--type'],
    ],
  )
})

test('afterAllArtifactBuild notarizes and staples DMG and emits macos-signing-attestation.json', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wisle-after-all-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dmgPath = path.join(dir, 'Wisle-0.3.18-mac-arm64.dmg')
  const zipPath = path.join(dir, 'Wisle-0.3.18-mac-arm64.zip')
  writeFileSync(dmgPath, 'signed-dmg-bytes')
  writeFileSync(zipPath, 'signed-zip-bytes')

  const calls = []
  await afterAllArtifactBuild.notarizeAndVerifyArtifacts(
    { outDir: dir, artifactPaths: [dmgPath, zipPath] },
    {
      platform: 'darwin',
      env: {
        APPLE_ID: 'dev@example.com',
        APPLE_APP_SPECIFIC_PASSWORD: 'pw',
        APPLE_TEAM_ID: 'TEAM1',
        WISLE_REQUIRE_MAC_NOTARIZE: '1',
      },
      logger: { log: () => {} },
      execFileSync: (cmd, args) => {
        calls.push([cmd, args[0]])
        return 'ok'
      },
    },
  )
  assert.deepEqual(calls, [
    ['xcrun', 'notarytool'],
    ['xcrun', 'stapler'],
    ['xcrun', 'stapler'],
    ['codesign', '--verify'],
    ['spctl', '--assess'],
  ])
  const attestation = JSON.parse(
    readFileSync(path.join(dir, afterAllArtifactBuild.ATTESTATION_FILENAME), 'utf8'),
  )
  assert.equal(attestation.schemaVersion, 1)
  assert.equal(attestation.notarized, true)
  assert.equal(attestation.dmgs[0].name, 'Wisle-0.3.18-mac-arm64.dmg')
  assert.equal(attestation.dmgs[0].sha256, createHash('sha256').update('signed-dmg-bytes').digest('hex'))
  assert.equal(attestation.zips[0].name, 'Wisle-0.3.18-mac-arm64.zip')
  assert.equal(attestation.zips[0].sha256, createHash('sha256').update('signed-zip-bytes').digest('hex'))
})
