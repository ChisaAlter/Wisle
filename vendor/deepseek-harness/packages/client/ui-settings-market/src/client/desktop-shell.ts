/**
 * Desktop shell bridge used by the marketplace settings section.
 * Absent outside the desktop app, so registration branches on it.
 * The section is desktop-owned: the curated catalog, install, update,
 * and uninstall all run in the Electron main process; this file only
 * types that preload face.
 */

/** One curated catalog row mapped by the desktop main process. */
export type MarketItem = {
  /** Registry `owner/name` id — the install key. */
  id: string
  owner: string
  repo: string
  description: string
  stars: number
  /** npm package name when the row installs from the registry, else ''. */
  packageName: string
  homepage: string
  /** CLI spec the desktop engine resolved for this row. */
  installSpec: string
  category: string
  deprecated?: boolean
  npm?: string | null
  screenshots?: string[]
  added?: string
}

/** Durable desktop operation summary; logs are redacted in the main process. */
export type MarketOperation = {
  id: string
  kind: 'install' | 'update' | 'uninstall' | 'batch'
  target: string
  status: 'running' | 'succeeded' | 'failed' | 'interrupted'
  startedAt: number
  finishedAt?: number
  log: string
  error?: string
}

/** Preferences and recent operations owned by the desktop user-data directory. */
export type MarketplaceState = { ok: boolean; favorites: string[]; operations: MarketOperation[] }

/** Compatibility verdict against the host desktop API version. */
export type DesktopCompatibilityStatus = 'compatible' | 'incompatible' | 'unknown'

/** Bounded public README and manifest facts; desktopCompatibility is verified against hostDesktopApiVersion. */
export type MarketplaceDetails = {
  ok: boolean
  partial: boolean
  readme: string
  version: string
  requirements: string[]
  desktopApiVersion?: string | null
  hostDesktopApiVersion?: string
  desktopCompatibility?: DesktopCompatibilityStatus
  capabilities?: string[]
  toolEffects?: Record<string, string | Record<string, string>>
}

/** Per-plugin desktop capability manifest, active grants, and tool effect policies. */
export type PluginCapabilityInfo = {
  ok: boolean
  pluginId: string
  desktopApiVersion: string | null
  hostDesktopApiVersion: string
  compatibility: DesktopCompatibilityStatus
  declaredCapabilities: string[]
  grantedCapabilities: string[]
  toolEffects: Record<string, string | Record<string, string>>
  spec: string | null
  isLocalDev: boolean
  error?: string
}

/** One catalog category chip with its localized label. */
export type MarketCategory = {
  id: string
  label: string
  count: number
}

/** Catalog payload returned by `window.shell.listMarketplace`. */
export type MarketCatalog = {
  ok: boolean
  items: MarketItem[]
  categories: MarketCategory[]
  fetchedAt: number
  source: string
  /** Cache/offline notice; empty when the catalog is live. */
  warning: string
}

/** One installed plugin row from `window.shell.listInstalledPlugins`. */
export type InstalledPlugin = {
  name: string
  spec: string
  bundle?: boolean
  dropped?: boolean
  isLocalDev?: boolean
}

/** Installed-plugin payload from the desktop profile manifest. */
export type InstalledPayload = {
  ok: boolean
  plugins?: InstalledPlugin[]
}

/** One installed catalog row's current-to-latest comparison. */
export type MarketplaceUpdateStatus = {
  id: string
  packageName: string
  kind: 'npm' | 'github' | 'linked' | 'unknown'
  current: string | null
  latest: string | null
  updateAvailable: boolean
  checkFailed?: boolean
}

/** Update-check payload keyed by catalog id. */
export type MarketplaceUpdatesPayload = {
  ok: boolean
  updates: Record<string, MarketplaceUpdateStatus>
  checkedAt: number
  warning?: string
}

/** Result of an install, update, uninstall, sideload, or reload operation. */
export type PluginOpResult = {
  ok: boolean
  error?: string
  /** The plugin needs approval to run build scripts on this machine. */
  needsAllowBuilds?: boolean
  /** allowBuilds keys to pass back once the user approves. */
  allowBuilds?: string[]
  log?: string
  /** False when the profile write landed but Harness did not come back. */
  harnessStarted?: boolean
  /** True when profile changes were saved and Harness awaits an explicit reload. */
  restartPending?: boolean
  isLocalDev?: boolean
  localPath?: string
  packageName?: string
  pluginId?: string
  info?: PluginCapabilityInfo
  rolledBack?: boolean
  rollbackError?: string
  historyWarning?: string
}

/** One `shell:plugin-progress` line during install/uninstall/restart. */
export type PluginProgress = {
  phase: string
  line?: string
}

export type WorkspaceBundlePlugin = {
  name: string
  spec: string
  reinstallSpec: string | null
  valid: boolean
  error: string | null
  status: 'installed' | 'missing'
}

export type WorkspaceBundleSkill = {
  id: string
  name: string
  source: string
  sourceType: 'project' | 'github' | 'invalid'
  valid: boolean
  error: string | null
  status: 'installed' | 'missing'
}

export type WorkspaceBundleMcp = {
  id: string
  name: string
  transport: string
  endpoint: string
  valid: boolean
  error: string | null
  status: 'installed' | 'missing'
  envVars: string[]
  maskedEnv: Record<string, string>
  maskedHeaders: Record<string, string>
}

export type WorkspaceBundleEnvVar = {
  name: string
  isSet: boolean
  usedBy: string[]
}

export type WorkspaceBundleInspectResult = {
  ok: boolean
  exists: boolean
  error?: string
  projectRoot?: string
  projectName?: string
  bundlePath?: string
  bundleRelPath?: string
  version?: number | null
  name?: string
  plugins: WorkspaceBundlePlugin[]
  skills: WorkspaceBundleSkill[]
  mcpServers: WorkspaceBundleMcp[]
  requiredEnvVars: WorkspaceBundleEnvVar[]
  summary: { total: number; installed: number; missing: number }
  rawYaml: string
}

export type WorkspaceBundleApplyOptions = {
  projectRoot?: string
  confirmed: boolean
  selectedPlugins?: string[]
  selectedSkills?: string[]
  selectedMcpServers?: string[]
  envValues?: Record<string, string>
  overwrite?: boolean
}

export type WorkspaceBundleApplyResult = {
  ok: boolean
  requiresConfirmation?: boolean
  error?: string
  plugins: Array<{ name: string; spec: string; status: string; error?: string }>
  skills: Array<{ id: string; status: string; error?: string }>
  mcpServers: Array<{ id: string; status: string; error?: string }>
  needsRestart: boolean
  harnessStarted?: boolean
}

export type WorkspaceBundleExportResult = {
  ok: boolean
  error?: string
  bundlePath?: string
  bundleRelPath?: string
  yaml: string
  counts?: { plugins: number; skills: number; mcpServers: number }
}

export type IdeImportMcpRow = {
  id: string
  name: string
  transport?: string
  endpoint: string
  enabled?: boolean
  conflict?: boolean
  hasSecrets?: boolean
}

export type IdeImportSkillRow = {
  id: string
  name: string
  displayName?: string
  conflict?: boolean
}

export type IdeImportScanResult = {
  sourcePreset?: string
  sourceHome?: string
  sourceHasData?: boolean
  mcp: IdeImportMcpRow[]
  skills: IdeImportSkillRow[]
  ideSources?: Array<{ preset: string; available: boolean; mcpCount: number; skillDirCount: number }>
}

export type IdeImportApplyResult = {
  ok: boolean
  error?: string
  mcp?: Array<{ id: string; status: string; error?: string }>
  skills?: Array<{ id: string; status: string; error?: string }>
}

/** The preload-exposed desktop API used by the marketplace section. */
export type DesktopShell = {
  getMarketplaceDetails?: (id: string, options?: { force?: boolean }) => Promise<MarketplaceDetails>
  getMarketplaceState?: () => Promise<MarketplaceState>
  setMarketplaceFavorite?: (id: string, favorite: boolean) => Promise<MarketplaceState>
  updateMarketplacePlugins?: (ids: string[]) => Promise<PluginOpResult>
  listMarketplace?: (options?: { refresh?: boolean; locale?: string }) => Promise<MarketCatalog>
  listInstalledPlugins?: () => Promise<InstalledPayload>
  checkMarketplaceUpdates?: (options?: { force?: boolean }) => Promise<MarketplaceUpdatesPayload>
  installMarketplacePlugin?: (id: string, options?: { allowBuilds?: string[]; grantedCapabilities?: string[]; packageName?: string }) => Promise<PluginOpResult>
  updateMarketplacePlugin?: (id: string, options?: { allowBuilds?: string[] }) => Promise<PluginOpResult>
  uninstallPlugin?: (name: string) => Promise<PluginOpResult>
  onPluginProgress?: (listener: (payload: PluginProgress) => void) => () => void
  reloadHarness?: () => Promise<PluginOpResult>
  reloadPlugin?: (pluginId: string) => Promise<PluginOpResult>
  pickLocalPluginDir?: () => Promise<{ ok: boolean; cancelled?: boolean; path?: string; error?: string }>
  sideloadLocalPlugin?: (dirPath: string, options?: { grantedCapabilities?: string[] }) => Promise<PluginOpResult>
  getPluginCapabilities?: (pluginId: string) => Promise<PluginCapabilityInfo>
  setPluginCapability?: (pluginId: string, capability: string, granted: boolean) => Promise<PluginCapabilityInfo>
  getConfig?: () => Promise<{ developerMode?: boolean; [key: string]: unknown }>
  saveConfig?: (patch: { developerMode?: boolean; [key: string]: unknown }) => Promise<{ ok: boolean; error?: string }>
  inspectWorkspaceBundle?: (options?: { projectRoot?: string }) => Promise<WorkspaceBundleInspectResult>
  applyWorkspaceBundle?: (options: WorkspaceBundleApplyOptions) => Promise<WorkspaceBundleApplyResult>
  exportWorkspaceBundle?: (options?: { projectRoot?: string; name?: string; write?: boolean }) => Promise<WorkspaceBundleExportResult>
  scanIdeImport?: (options?: { sourcePreset?: string; projectRoot?: string }) => Promise<IdeImportScanResult>
  applyIdeImport?: (options: { sourcePreset?: string; confirmed?: boolean; selectedMcpIds?: string[]; selectedSkillIds?: string[]; overwrite?: boolean }) => Promise<IdeImportApplyResult>
}

/**
 * Read the desktop bridge if present.
 * @returns the preload API, or null in a plain browser.
 */
export function desktopShell(): DesktopShell | null {
  /* v8 ignore next -- the browser bundle always has window */
  if (typeof window === 'undefined') return null
  const api = (window as Window & { shell?: DesktopShell }).shell
  return api && typeof api === 'object' ? api : null
}

/** Desktop shell object that actually implements the marketplace IPC methods. */
type MarketDesktopApi = DesktopShell & Required<Pick<
  DesktopShell,
  'listMarketplace' | 'listInstalledPlugins' | 'checkMarketplaceUpdates'
  | 'getMarketplaceState' | 'setMarketplaceFavorite' | 'updateMarketplacePlugins'
  | 'getMarketplaceDetails'
  | 'installMarketplacePlugin' | 'updateMarketplacePlugin' | 'uninstallPlugin' | 'onPluginProgress'
>>

/**
 * Whether the preload object can drive the marketplace section.
 * @param shell - `window.shell`, or null in a plain browser.
 * @returns true only when catalog, update, mutation, and progress APIs are functions.
 */
export function hasMarketApi(shell: DesktopShell | null): shell is MarketDesktopApi {
  return Boolean(
    shell?.listMarketplace
    && shell.listInstalledPlugins
    && shell.checkMarketplaceUpdates
    && shell.installMarketplacePlugin
    && shell.updateMarketplacePlugin
    && shell.getMarketplaceState
    && shell.getMarketplaceDetails
    && shell.setMarketplaceFavorite
    && shell.updateMarketplacePlugins
    && shell.uninstallPlugin
    && shell.onPluginProgress,
  )
}
