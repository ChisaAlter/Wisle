/** Validated current-layout snapshots; undo history belongs to the live window. */
import { applyOp, createIdMinter, EMPTY_HISTORY, planSettle, replay, type LayoutState } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import { isContentTab } from './contract/seed.ts'
import type { SurfaceState } from './stores.ts'

/** Persistence namespace shared by scoped stores and startup discovery. */
export const sidebarPersistence = 'dsh.sidebar-right.v1'

const PANE_ID_RE = /^(?:pane|float)[1-9][0-9]*$/u
const SPLIT_ID_RE = /^split[1-9][0-9]*$/u
const TAB_ID_RE = /^tab[1-9][0-9]*$/u

interface ParsedRect {
  x: number
  y: number
  width: number
  height: number
}

interface ParsedPaneNode {
  kind: 'pane'
  id: string
  host: 'dock' | 'float'
  tabs: string[]
  activeTabId?: string
  rect?: ParsedRect
}

interface ParsedSplitNode {
  kind: 'split'
  id: string
  axis: 'row' | 'column'
  children: string[]
  sizes: number[]
}

type ParsedNode = ParsedPaneNode | ParsedSplitNode

interface ParsedTab {
  id: string
  kind: string
  contentId: string
  title: string
}

interface ParsedSurface {
  layout: {
    nodes: Record<string, ParsedNode>
    tabs: Record<string, ParsedTab>
    rootId: string
    floats: string[]
    activePaneId: string
    expanded: boolean
    mode: 'push' | 'fullscreen'
  }
  minted: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPositiveNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0
}

function isPaneId(value: unknown): value is string {
  return typeof value === 'string' && PANE_ID_RE.test(value)
}

function isSplitId(value: unknown): value is string {
  return typeof value === 'string' && SPLIT_ID_RE.test(value)
}

function isNodeId(value: unknown): value is string {
  return isPaneId(value) || isSplitId(value)
}

function isTabId(value: unknown): value is string {
  return typeof value === 'string' && TAB_ID_RE.test(value)
}

function parseRect(value: unknown): ParsedRect | null {
  if (!isPlainObject(value)) return null
  const { x, y, width, height } = value
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isPositiveNumber(width) || !isPositiveNumber(height)) return null
  return { x, y, width, height }
}

function parseNode(value: unknown): ParsedNode | null {
  if (!isPlainObject(value)) return null
  if (value.kind === 'pane') {
    const { id, host, tabs, activeTabId, rect } = value
    if (!isPaneId(id) || (host !== 'dock' && host !== 'float') || !Array.isArray(tabs)) return null
    for (const tab of tabs) {
      if (!isTabId(tab)) return null
    }
    if (activeTabId !== undefined && !isTabId(activeTabId)) return null
    let parsedRect: ParsedRect | undefined
    if (rect !== undefined) {
      const checked = parseRect(rect)
      if (checked === null) return null
      parsedRect = checked
    }
    return {
      kind: 'pane',
      id,
      host,
      tabs: [...tabs],
      ...(activeTabId === undefined ? {} : { activeTabId }),
      ...(parsedRect === undefined ? {} : { rect: parsedRect }),
    }
  }
  if (value.kind === 'split') {
    const { id, axis, children, sizes } = value
    if (!isSplitId(id) || (axis !== 'row' && axis !== 'column')) return null
    if (!Array.isArray(children) || children.length < 2) return null
    for (const child of children) {
      if (!isNodeId(child)) return null
    }
    if (!Array.isArray(sizes) || sizes.length < 2) return null
    for (const size of sizes) {
      if (!isPositiveNumber(size)) return null
    }
    return { kind: 'split', id, axis, children: [...children], sizes: [...sizes] }
  }
  return null
}

function parseTab(value: unknown): ParsedTab | null {
  if (!isPlainObject(value)) return null
  const { id, kind, contentId, title } = value
  if (!isTabId(id) || typeof kind !== 'string' || kind.length === 0
    || typeof contentId !== 'string' || contentId.length === 0 || typeof title !== 'string') {
    return null
  }
  return { id, kind, contentId, title }
}

function parseSurface(value: unknown): ParsedSurface | null {
  if (!isPlainObject(value)) return null
  const { layout: rawLayout, minted } = value
  if (typeof minted !== 'number' || !Number.isSafeInteger(minted) || minted < 0) return null
  if (!isPlainObject(rawLayout)) return null
  const { nodes: rawNodes, tabs: rawTabs, rootId, floats, activePaneId, expanded, mode } = rawLayout
  if (!isPlainObject(rawNodes) || !isPlainObject(rawTabs)) return null
  if (!isNodeId(rootId) || !isPaneId(activePaneId) || typeof expanded !== 'boolean'
    || (mode !== 'push' && mode !== 'fullscreen') || !Array.isArray(floats)) {
    return null
  }
  for (const floatId of floats) {
    if (!isPaneId(floatId)) return null
  }
  const nodes: Record<string, ParsedNode> = {}
  for (const [key, entry] of Object.entries(rawNodes)) {
    if (!isNodeId(key)) return null
    const parsed = parseNode(entry)
    if (parsed === null) return null
    nodes[key] = parsed
  }
  const tabs: Record<string, ParsedTab> = {}
  for (const [key, entry] of Object.entries(rawTabs)) {
    if (!isTabId(key)) return null
    const parsed = parseTab(entry)
    if (parsed === null) return null
    tabs[key] = parsed
  }
  return {
    layout: { nodes, tabs, rootId, floats: [...floats], activePaneId, expanded, mode },
    minted,
  }
}

function validateReferences(value: ParsedSurface): void {
  const { layout, minted } = value
  const reject: () => never = () => { throw new Error('Invalid saved sidebar layout references') }
  const visited = new Set<string>()
  const usedTabs = new Set<string>()
  const pending = [{ id: layout.rootId, host: 'dock' }, ...layout.floats.map(id => ({ id, host: 'float' }))]
  for (const [id, entry] of [...Object.entries(layout.nodes), ...Object.entries(layout.tabs)]) {
    if (entry.id !== id || Number(id.replace(/^[a-z]+/u, '')) > minted) reject()
  }
  for (const { id, host } of pending) {
    const entry = layout.nodes[id]
    if (visited.has(id) || entry === undefined) reject()
    visited.add(id)
    if (entry.kind === 'split') {
      if (host !== 'dock' || id !== layout.rootId || entry.axis !== 'row' || entry.children.length !== 2
        || entry.children.length !== entry.sizes.length
        || Math.abs(entry.sizes.reduce((sum, size) => sum + size, 0) - 1) > 1e-9) reject()
      pending.push(...entry.children.map(id => ({ id, host })))
    } else {
      if (entry.host !== host || (host === 'float' ? entry.rect === undefined || entry.tabs.length !== 1 : entry.rect !== undefined)) reject()
      if (entry.tabs.length === 0 ? entry.activeTabId !== undefined : !entry.tabs.includes(entry.activeTabId ?? '')) reject()
      for (const tab of entry.tabs) {
        if (usedTabs.has(tab) || layout.tabs[tab] === undefined) reject()
        usedTabs.add(tab)
      }
    }
  }
  if (visited.size !== Object.keys(layout.nodes).length || usedTabs.size !== Object.keys(layout.tabs).length
    || layout.nodes[layout.activePaneId]?.kind !== 'pane') reject()
}

function restoredLayout(layout: LayoutState, minted: number): LayoutState {
  const transient = Object.values(layout.tabs).filter(isContentTab)
  if (transient.length === 0) return layout
  let restored = layout
  for (const tab of transient) restored = applyOp(restored, { type: 'closeTab', tabId: tab.id }).state
  restored = replay(restored, planSettle(restored, createIdMinter(minted).next))
  const root = restored.nodes[restored.rootId]
  if (root?.kind === 'pane' && root.tabs.length === 0) {
    return { ...restored, expanded: false, mode: 'push' }
  }
  return restored
}

interface LayoutCacheEntry {
  readonly raw: string
  readonly desktop: boolean
  readonly surface: SurfaceState | undefined
}

/** Per-session in-memory cache validated against the raw storage string. */
const layoutCache = new Map<string, LayoutCacheEntry>()

/** The bundled desktop shell owns both its guide cards and the initial panel state. */
export function isDesktopShell(): boolean {
  return typeof window !== 'undefined'
    && typeof (window as Window & { shell?: { listDir?: unknown } }).shell?.listDir === 'function'
}

/**
 * Restore one validated Session layout with a fresh in-window undo history.
 * @param sessionId - storage scope.
 * @returns the saved surface, or undefined when absent, inaccessible or invalid.
 */
export function readSidebarLayout(sessionId: string): SurfaceState | undefined {
  if (typeof localStorage === 'undefined') return undefined
  let raw: string | null
  try { raw = localStorage.getItem(`${sidebarPersistence}.${sessionId}`) }
  catch (_storageUnavailable) { return undefined }
  if (raw === null) {
    layoutCache.delete(sessionId)
    return undefined
  }
  const desktop = isDesktopShell()
  const cached = layoutCache.get(sessionId)
  if (cached !== undefined && cached.raw === raw && cached.desktop === desktop) {
    return cached.surface
  }
  try {
    const decoded: unknown = JSON.parse(raw)
    if (!isPlainObject(decoded) || !isPlainObject(decoded.bySession)) {
      throw new Error('Invalid saved sidebar layout envelope')
    }
    const saved = decoded.bySession[sessionId]
    if (saved === undefined) {
      layoutCache.set(sessionId, { raw, desktop, surface: undefined })
      return undefined
    }
    const parsed = parseSurface(saved)
    if (parsed === null) throw new Error('Invalid saved sidebar layout surface')
    validateReferences(parsed)
    const restored = restoredLayout(parsed.layout as unknown as LayoutState, parsed.minted)
    // DSHD restored its original right-panel track. A saved native Sidebar
    // expansion from the interim shell must not cover that track on startup.
    const result: SurfaceState = {
      layout: desktop ? { ...restored, expanded: false } : restored,
      minted: parsed.minted,
      history: EMPTY_HISTORY,
    }
    layoutCache.set(sessionId, { raw, desktop, surface: result })
    return result
  } catch (_invalidLayout) {
    clearSidebarLayout(sessionId)
    return undefined
  }
}

/**
 * Persist current layout and identity allocation without retaining undo entries.
 * @param sessionId - storage scope.
 * @param surface - current in-memory surface.
 */
export function writeSidebarLayout(sessionId: string, surface: SurfaceState): void {
  if (typeof localStorage === 'undefined') return
  const saved = { bySession: { [sessionId]: { layout: surface.layout, minted: surface.minted } } }
  const raw = JSON.stringify(saved)
  try {
    localStorage.setItem(`${sidebarPersistence}.${sessionId}`, raw)
    layoutCache.delete(sessionId)
  } catch (error) { console.error('Sidebar layout persistence failed:', error) }
}

/**
 * Remove only one Session's persisted layout.
 * @param sessionId - storage scope to discard.
 */
export function clearSidebarLayout(sessionId: string): void {
  layoutCache.delete(sessionId)
  if (typeof localStorage === 'undefined') return
  try { localStorage.removeItem(`${sidebarPersistence}.${sessionId}`) }
  catch (_storageUnavailable) { /* The invalid layout is still excluded from this window. */ }
}
