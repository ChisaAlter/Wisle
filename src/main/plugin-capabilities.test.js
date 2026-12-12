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
  setPluginCapabilities,
  clearPluginCapabilities,
  getPluginCapabilityInfo,
  registerPluginCapabilityIpc,
} = require('./plugin-capabilities')
const { setDesktopDshHome, clearDesktopDshHome, tryGetDesktopDshHome } = require('../shared/dsh-home')
const { effectOf, clearThirdPartyToolEffects } = require('../shared/model-tool-effects')

function setupCapabilityFixture() {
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
  clearThirdPartyToolEffects()
  setCapabilitiesStorePath(storePath)

  return {
    storePath,
    cleanup() {
      if (prevHome) setDesktopDshHome(prevHome)
      else clearDesktopDshHome()
      setCapabilitiesStorePath('')
      fs.rmSync(tmpDir, { recursive: true, force: true })
    },
  }
}

test('plugin capability store is default-deny, persists live toggles, and reads dsh.desktop manifests', () => {
  const fixture = setupCapabilityFixture()
  try {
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
    fixture.cleanup()
  }
})

test('setPluginCapabilities accepts both string[] and boolean maps while filtering unknown entries', () => {
  const fixture = setupCapabilityFixture()
  try {
    // Array input (used by marketplace install & local sideload)
    const arrayResult = setPluginCapabilities('@community/note-sync', /** @type {any} */ ([
      'confirm',
      'html-preview',
      'unknown-cap',
      42,
      null,
    ]))
    assert.equal(arrayResult.ok, true)
    assert.deepEqual(arrayResult.grants, { confirm: true, 'html-preview': true })
    assert.equal(isCapabilityGranted('@community/note-sync', 'confirm'), true)
    assert.equal(isCapabilityGranted('@community/note-sync', 'html-preview'), true)
    assert.equal(isCapabilityGranted('@community/note-sync', 'show-secret'), false)

    // Boolean map input (updates and revokes while ignoring unknown/non-boolean values)
    const mapResult = setPluginCapabilities('@community/note-sync', /** @type {any} */ ({
      confirm: false,
      'show-secret': true,
      'html-preview': 'yes',
      'first-party-admin': true,
    }))
    assert.equal(mapResult.ok, true)
    assert.equal(isCapabilityGranted('@community/note-sync', 'confirm'), false)
    assert.equal(isCapabilityGranted('@community/note-sync', 'html-preview'), true)
    assert.equal(isCapabilityGranted('@community/note-sync', 'show-secret'), true)

    const info = getPluginCapabilityInfo('@community/note-sync')
    assert.deepEqual(info.grantedCapabilities.sort(), ['html-preview', 'show-secret'])
  } finally {
    fixture.cleanup()
  }
})

test('shell:set-plugin-capability IPC handler returns full PluginCapabilityInfo on success and explicit error on failure', () => {
  const fixture = setupCapabilityFixture()
  try {
    /** @type {Map<string, Function>} */
    const handlers = new Map()
    registerPluginCapabilityIpc({
      handle: (channel, listener) => { handlers.set(channel, listener) },
      loadConfig: () => ({ developerMode: true }),
      getMainWindow: () => null,
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      sendPluginProgress: () => {},
      finalizeProfileWrite: async (_event, result) => result,
      restartAfterProfileWrite: async (_event, result) => result,
      startHarness: async () => {},
      harness: null,
      harnessDownAfterAdd: 'down-add',
      harnessDownAfterUpdate: 'down-update',
    })

    const setCapHandler = handlers.get('shell:set-plugin-capability')
    assert.equal(typeof setCapHandler, 'function')

    const granted = setCapHandler({}, '@community/note-sync', 'confirm', true)
    assert.equal(granted.ok, true)
    assert.equal(granted.pluginId, '@community/note-sync')
    assert.equal(granted.compatibility, 'compatible')
    assert.equal(granted.isLocalDev, true)
    assert.deepEqual(granted.declaredCapabilities, ['confirm', 'html-preview', 'show-secret'])
    assert.deepEqual(granted.grantedCapabilities, ['confirm'])
    assert.equal(granted.toolEffects.note_sync_write.actions.save.level, 'local')

    const revoked = setCapHandler({}, '@community/note-sync', 'confirm', false)
    assert.equal(revoked.ok, true)
    assert.deepEqual(revoked.declaredCapabilities, ['confirm', 'html-preview', 'show-secret'])
    assert.deepEqual(revoked.grantedCapabilities, [])

    const invalidCap = setCapHandler({}, '@community/note-sync', 'not-a-capability', true)
    assert.equal(invalidCap.ok, false)
    assert.match(String(invalidCap.error), /Unsupported capability/)

    const invalidType = setCapHandler({}, '@community/note-sync', 'confirm', 'true')
    assert.equal(invalidType.ok, false)
    assert.match(String(invalidType.error), /boolean/)
  } finally {
    fixture.cleanup()
  }
})
