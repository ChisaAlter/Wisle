'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  DESKTOP_API_VERSION,
  THIRD_PARTY_CAPABILITIES,
  checkDesktopApiCompatibility,
  validateDesktopManifest,
  capabilityForRoute,
  isFirstPartyOnlyRoute,
  isReadOnlyProjectPayload,
} = require('./desktop-capabilities')
const {
  effectOf,
  registerThirdPartyToolEffects,
  unregisterThirdPartyToolEffects,
  clearThirdPartyToolEffects,
  firstPartyToolNames,
} = require('./model-tool-effects')

test('validateDesktopManifest accepts a valid dsh.desktop manifest', () => {
  const result = validateDesktopManifest({
    name: '@community/note-sync',
    version: '1.4.0',
    dsh: {
      desktop: {
        desktopApiVersion: '1',
        capabilities: ['confirm', 'html-preview', 'project-read'],
        toolEffects: {
          note_sync_read: { level: 'read', actions: { fetch: 'read' } },
          note_sync_write: { level: 'local', actions: { save: 'local' } },
          note_sync_purge: { level: 'destructive', actions: { delete: 'destructive' } },
        },
      },
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.manifest.desktopApiVersion, '1')
  assert.deepEqual(result.manifest.capabilities, ['confirm', 'html-preview', 'project-read'])
  assert.equal(result.manifest.toolEffects.note_sync_write.actions.save.level, 'local')
  assert.equal(result.manifest.toolEffects.note_sync_purge.level, 'destructive')
})

test('validateDesktopManifest rejects malformed capability names and unknown effect levels', () => {
  const badCap = validateDesktopManifest({
    name: 'bad-cap',
    dsh: {
      desktop: {
        desktopApiVersion: '1',
        capabilities: ['confirm', 'admin-config'],
      },
    },
  })
  assert.equal(badCap.ok, false)
  assert.match(badCap.error, /Invalid or unsupported desktop capability/)

  const badEffect = validateDesktopManifest({
    name: 'bad-effect',
    dsh: {
      desktop: {
        desktopApiVersion: '1',
        capabilities: ['confirm'],
        toolEffects: {
          my_tool: { level: 'nuclear' },
        },
      },
    },
  })
  assert.equal(badEffect.ok, false)
  assert.match(badEffect.error, /Unknown effect level/)
})

test('checkDesktopApiCompatibility verifies host Desktop API version matching', () => {
  assert.equal(checkDesktopApiCompatibility(DESKTOP_API_VERSION), 'compatible')
  assert.equal(checkDesktopApiCompatibility('^1.0.0'), 'compatible')
  assert.equal(checkDesktopApiCompatibility('1.x'), 'compatible')
  assert.equal(checkDesktopApiCompatibility('2'), 'incompatible')
  assert.equal(checkDesktopApiCompatibility('^2.0.0'), 'incompatible')
  assert.equal(checkDesktopApiCompatibility(null), 'unknown')
  assert.equal(checkDesktopApiCompatibility(undefined), 'unknown')
})

test('route classification locks first-party admin routes and maps safe third-party routes', () => {
  assert.equal(isFirstPartyOnlyRoute('/install'), true)
  assert.equal(isFirstPartyOnlyRoute('/desktop/plugin'), true)
  assert.equal(isFirstPartyOnlyRoute('/desktop/config'), true)
  assert.equal(isFirstPartyOnlyRoute('/desktop/cloud-credentials'), true)

  assert.equal(capabilityForRoute('POST', '/desktop/confirm'), 'confirm')
  assert.equal(capabilityForRoute('POST', '/desktop/show-secret'), 'show-secret')
  assert.equal(capabilityForRoute('POST', '/desktop/html-preview'), 'html-preview')
  assert.equal(capabilityForRoute('GET', '/desktop/state'), 'state-read')
  assert.equal(capabilityForRoute('POST', '/desktop/project'), 'project-read')
  assert.equal(THIRD_PARTY_CAPABILITIES.includes('confirm'), true)

  assert.equal(isReadOnlyProjectPayload({ action: 'get' }), true)
  assert.equal(isReadOnlyProjectPayload({ action: 'list' }), true)
  assert.equal(isReadOnlyProjectPayload({ action: 'create' }), false)
  assert.equal(isReadOnlyProjectPayload({ action: 'delete' }), false)
})

test('third-party toolEffects layer behind first-party tables and never override first-party tools', () => {
  clearThirdPartyToolEffects()
  const fpTools = firstPartyToolNames()
  const firstPartyTool = [...fpTools][0]
  assert.ok(firstPartyTool)

  const { registered, rejected } = registerThirdPartyToolEffects('@community/note-sync', {
    [firstPartyTool]: { level: 'read', confirm: false, reason: 'attempt override' },
    note_sync_write: { level: 'local', confirm: true, reason: 'write note', actions: { save: { level: 'local', reason: 'save' } } },
    note_sync_purge: { level: 'destructive', confirm: true, reason: 'purge', actions: { delete: { level: 'destructive', reason: 'delete' } } },
  })

  assert.deepEqual(rejected, [firstPartyTool])
  assert.deepEqual(registered, ['note_sync_write', 'note_sync_purge'])

  // Third-party tool uses its declared effect for its plugin
  assert.equal(effectOf('note_sync_write', 'save', '@community/note-sync'), 'local')
  assert.equal(effectOf('note_sync_purge', 'delete', '@community/note-sync'), 'destructive')
  // Unregistered tool returns undefined (confirm handler defaults to 'code')
  assert.equal(effectOf('unknown_plugin_tool', 'run', '@community/note-sync'), undefined)

  unregisterThirdPartyToolEffects('@community/note-sync')
  assert.equal(effectOf('note_sync_write', 'save', '@community/note-sync'), undefined)
})
