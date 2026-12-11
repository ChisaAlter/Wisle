'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  setCapabilitiesStorePath,
  isCapabilityGranted,
  setPluginCapability,
  clearPluginCapabilities,
  getPluginCapabilityInfo,
} = require('./plugin-capabilities')
const { setDesktopDshHome, clearDesktopDshHome, tryGetDesktopDshHome } = require('../shared/dsh-home')
const { effectOf, clearThirdPartyToolEffects } = require('../shared/model-tool-effects')

test('plugin capability store is default-deny, persists live toggles, and reads dsh.desktop manifests', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-cap-store-'))
  const storePath = path.join(tmpDir, 'plugin-capabilities.json')
  const prevHome = tryGetDesktopDshHome()
  const dshHome = path.join(tmpDir, 'dsh-home')
  const profileDir = path.join(dshHome, 'profiles', 'web')
  const pkgDir = path.join(profileDir, 'node_modules', '@community', 'note-sync')
  fs.mkdirSync(pkgDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'profile',
    dependencies: {
      '@community/note-sync': 'link:/Users/dev/wisle-note-sync',
    },
  }))
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@community/note-sync',
    version: '1.4.0',
    dsh: {
      desktop: {
        desktopApiVersion: '1',
        capabilities: ['confirm', 'html-preview', 'show-secret'],
        toolEffects: {
          note_sync_write: { level: 'local', actions: { save: 'local' } },
          note_sync_purge: { level: 'destructive', actions: { delete: 'destructive' } },
        },
      },
    },
  }))

  setDesktopDshHome(dshHome)
  try {
    clearThirdPartyToolEffects()
    setCapabilitiesStorePath(storePath)

    // Default-deny before any grant
    assert.equal(isCapabilityGranted('@community/note-sync', 'html-preview'), false)

    // Grant one capability live
    setPluginCapability('@community/note-sync', 'html-preview', true)
    assert.equal(isCapabilityGranted('@community/note-sync', 'html-preview'), true)
    assert.equal(isCapabilityGranted('@community/note-sync', 'show-secret'), false)

    // Revoke live
    setPluginCapability('@community/note-sync', 'html-preview', false)
    assert.equal(isCapabilityGranted('@community/note-sync', 'html-preview'), false)

    // Read full capability info
    setPluginCapability('@community/note-sync', 'confirm', true)
    const info = getPluginCapabilityInfo('@community/note-sync')
    assert.equal(info.ok, true)
    assert.equal(info.compatibility, 'compatible')
    assert.equal(info.isLocalDev, true)
    assert.deepEqual(info.declaredCapabilities, ['confirm', 'html-preview', 'show-secret'])
    assert.deepEqual(info.grantedCapabilities, ['confirm'])
    assert.equal(info.toolEffects.note_sync_write.actions.save.level, 'local')

    // Clearing removes persisted grants and tool effects
    clearPluginCapabilities('@community/note-sync')
    assert.equal(isCapabilityGranted('@community/note-sync', 'confirm'), false)
    assert.equal(effectOf('note_sync_write', 'save', '@community/note-sync'), undefined)
  } finally {
    if (prevHome) setDesktopDshHome(prevHome)
    else clearDesktopDshHome()
    setCapabilitiesStorePath('')
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
