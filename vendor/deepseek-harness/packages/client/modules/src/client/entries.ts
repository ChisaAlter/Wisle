/** Page-owned Loader entries; transport-independent reconciliation, retries and code replacement. */
import type { FiberState } from '@deepseek-ai/cordis'
import type { Entry, Loader } from '@deepseek-ai/cordis-plugin-loader'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { parseBootManifest, readRelease } from './manifest.ts'
import type { BootManifest, ClientModuleLoader } from './manifest.ts'
import { ISOLATED_REALM_PROVIDER_ROWS } from './isolated-realms.ts'
import { ReleaseChangeGate, type ClientReleaseChange } from './release-change.ts'
import { notifySubscribers } from './notify.ts'
import { tearDownEntryFiber } from './entry-lifecycle.ts'
import { SyncedConfigEntry } from './synced-config.ts'

/** Page-local failures do not change the Host's bundle enablement. */
export interface ClientEntryState {
  /** True while a snapshot, retry or code replacement is being applied. */
  readonly syncing: boolean
  /** Package ids and failure texts from the latest reconciliation; a text names its error class unless that is plain `Error`. */
  readonly failures: readonly { readonly id: string; readonly message: string }[]
}

/**
 * The text a failure is published with.
 * @param error - the value an entry operation rejected with.
 * @returns a plain `Error`'s message; any other value stringified, which keeps a specific class name such as `TypeError`.
 */
function failureText(error: unknown): string {
  return error instanceof Error && error.name === 'Error' ? error.message : String(error)
}

function isZhCopy(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') return injected.toLowerCase().startsWith('zh')
  if (typeof document !== 'undefined' && document.documentElement.lang.trim() !== '') return document.documentElement.lang.toLowerCase().startsWith('zh')
  if (typeof navigator === 'object' && navigator.language.trim() !== '') return navigator.language.toLowerCase().startsWith('zh')
  return true
}


/** Module-table capabilities used within serialized entry operations. */
interface ModuleIndex {
  update(manifest: BootManifest, managed: Iterable<string>): void
  /** Reset a package's code while its previous records stay active for the runtime that is still running. */
  invalidateForReplacement(id: string, rev: string): void
  /** Release the previous records once the replaced runtime has been torn down. */
  releaseReplaced(id: string): void
  prune(roots: Iterable<string>): void
}

/** Numeric values mirror Cordis's const enum, which bundle loaders cannot import as a runtime object. */
const ACTIVE = 2 as FiberState.ACTIVE
const FAILED = 3 as FiberState.FAILED

const BOOTSTRAP_RELOAD_PATTERN = /client-modules: replacing bootstrap module .+ requires a page reload/
const BOOTSTRAP_RELOAD_STORAGE_KEY = 'dsh:client-modules:bootstrap-reload'
const BOOTSTRAP_RELOAD_COOLDOWN_MS = 10_000

/** Whether an error signals that the bootstrap module was rebuilt and requires a full page reload. */
function isBootstrapReloadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return BOOTSTRAP_RELOAD_PATTERN.test(message)
}

/** Resolve the live browser reloader on HTTP(S) origins (skipped in non-browser or jsdom test realms). */
function defaultBrowserReload(): (() => void) | undefined {
  if (typeof window === 'undefined') return undefined
  if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent)) return undefined
  const protocol = window.location?.protocol
  if (protocol !== 'http:' && protocol !== 'https:') return undefined
  if (typeof window.location?.reload !== 'function') return undefined
  return () => { window.location.reload() }
}

/**
 * Trigger a full page reload once per bootstrap revision with a cooldown guard in sessionStorage
 * so a stale host response can never cause an infinite reload loop.
 */
function triggerGuardedBootstrapReload(key: string, reloadPage: () => void, now = Date.now()): boolean {
  if (typeof window === 'undefined') return false
  try {
    const storage = window.sessionStorage
    const raw = storage.getItem(BOOTSTRAP_RELOAD_STORAGE_KEY)
    if (raw !== null) {
      const prev = JSON.parse(raw) as { key?: unknown; at?: unknown }
      if (prev.key === key) return false
      if (typeof prev.at === 'number' && Number.isFinite(prev.at) && now - prev.at >= 0 && now - prev.at < BOOTSTRAP_RELOAD_COOLDOWN_MS) {
        return false
      }
    }
    storage.setItem(BOOTSTRAP_RELOAD_STORAGE_KEY, JSON.stringify({ key, at: now }))
  } catch {
    // A page-local flag cannot survive navigation. Keep the retry UI when
    // the browser cannot persist the guard for the next document.
    return false
  }
  reloadPage()
  return true
}

/** Revisions and requests identify desired code; URLs only select its immutable delivery resource. */
function entryTargets(manifest: BootManifest): string {
  return JSON.stringify(manifest.modules.map(row => [row.id, row.rev, row.inject, row.external]))
}

/** Manages only entries created from the Host manifest; other Loader contributors retain ownership. */
export class ClientEntries {
  /** Stable observable consumed by page diagnostics through the renderer's injected hook. */
  readonly state: ObservableSnapshot<ClientEntryState> = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }
  // The modules bootstrap factory cannot request platform libraries before the shell supplies its seed.
  private snapshot: ClientEntryState = { syncing: false, failures: [] }
  private readonly listeners = new Set<() => void>()
  /** Admits only Host graphs of the page's boot release. */
  private readonly release: ReleaseChangeGate
  private readonly managed = new Map<string, Entry>()
  /** Latest synced values per package that has appeared in the graph, and the Config object of its current activation. */
  private readonly synced = new Map<string, SyncedConfigEntry>()
  private readonly revisions = new Map<string, string>()
  private loader: Loader | undefined
  private queue: Promise<void> = Promise.resolve()
  private desired: BootManifest
  private generation = 0
  private stopped = false
  private reloadScheduled = false
  private readonly reloadPage: (() => void) | undefined

  /**
   * Construct the page controller before Cordis boot.
   * @param modules - Module arrival and materialization owner.
   * @param index - Private descriptor replacement and unused-module cleanup.
   * @param reloadPage - Optional full-page reload hook for bootstrap replacement.
   */
  constructor(
    private readonly modules: ClientModuleLoader,
    private readonly index: ModuleIndex,
    reloadPage?: () => void,
  ) {
    this.desired = modules.manifest
    this.release = new ReleaseChangeGate(modules.manifest.release)
    this.reloadPage = reloadPage
  }

  /** Host release change to announce; undefined while the Host serves the page's boot release or a dismissed one. */
  get releaseChange(): ObservableSnapshot<ClientReleaseChange | undefined> {
    return this.release.change
  }

  /** Stop announcing the connected Host's release; updates stay paused until the Host returns to the boot release or the page reloads. */
  dismissRelease(): void {
    this.release.dismiss()
  }

  /**
   * Create the initial roster and retain its entry identities for subsequent reconciliation.
   * As the Host Loader group does, a row whose creation rejects (for example a module that exports no
   * plugin) is logged and stays an inactive entry, so one row cannot abort startup before the boot audit.
   * @param loader - Page Loader, already configured with the module system.
   * @param manifest - Initial roster audited by the boot caller.
   * @returns after initial entries and their activation settle; boot owns its activation audit.
   */
  start(loader: Loader, manifest: BootManifest): Promise<void> {
    if (this.loader !== undefined) throw new Error('client-modules: entries already started')
    this.loader = loader
    this.desired = manifest
    this.applyConfig(manifest)
    // Prepended so the Loader's interpolation runs inside this listener and cannot copy the returned object.
    loader.ctx.on('internal/config', (fiber, next) => {
      const config: unknown = next()
      // As the Loader's own listener does, skip fibers that are not an entry's root plugin (a child plugin inherits
      // its parent's entry) and keep their explicit config.
      if (fiber.entry === undefined || fiber.parent.fiber.entry === fiber.entry) return config
      const id = fiber.entry.options.name
      const synced = this.synced.get(id)
      if (synced === undefined) return config
      // A Client face with its own schema keeps Cordis's ordinary configuration; it must not also receive synced values.
      if (fiber.runtime?.Config === undefined) {
        // Resolving a candidate for the running instance (as `fiber.update()` does) keeps its object, as the Host keeps
        // an active instance's volatile references; only an activation receives a new one.
        if (synced.config !== undefined && fiber.effectiveConfig === synced.config) return synced.config
        const activation = synced.activate()
        // However the instance unloads (replacement, removal, a withdrawn dependency), its object stops receiving values.
        fiber.ctx.effect(() => () => { synced.release(activation) }, 'client-modules: synced configuration activation')
        return activation
      }
      if (synced.empty) return config
      throw new Error(`client-modules: the Client face of ${id} exports a Config schema; synced configuration requires the Host schema alone`)
    }, { prepend: true })
    loader.ctx.effect(() => () => {
      this.stopped = true
      this.generation++
      return this.queue
    }, 'client-modules: entry reconciliation')
    return this.enqueue(async () => {
      const create = async ({ id }: { readonly id: string }): Promise<void> => {
        await this.create(loader, id).catch((error: unknown) => { loader.ctx.logger.error(error) })
      }
      // The registry must be installed and its iframe factory registered before an isolated bundle executes.
      if (manifest.modules.some(row => row.isolation.script)) {
        await Promise.all(manifest.plugins.filter(row => ISOLATED_REALM_PROVIDER_ROWS.includes(row.id)).map(create))
        await loader.await()
      }
      await Promise.all(manifest.plugins.filter(row => !this.managed.has(row.id)).map(create))
      await loader.await()
      for (const row of this.modules.manifest.modules) this.revisions.set(row.id, row.rev)
    })
  }

  /**
   * Validate and apply the latest full Host graph. Changed targets cancel obsolete mounts; identical targets share pending loads.
   * The release is compared before the rest of the graph is validated: a graph of another release, including one whose
   * format this page cannot read, is not applied and {@link releaseChange} announces it.
   * @param graph - JSON-decoded graph received from the Host.
   * @returns after the queued reconciliation, or at once for another release; per-package failures remain available in {@link state}.
   */
  sync(graph: unknown): Promise<void> {
    if (!this.release.observe(readRelease(graph))) return Promise.resolve()
    const manifest = parseBootManifest(graph)
    if (entryTargets(manifest) !== entryTargets(this.desired)) this.generation++
    this.desired = manifest
    // Configuration is not code: it applies at once, before queued entry work creates or replaces any entry.
    if (this.loader !== undefined) this.applyConfig(manifest)
    const generation = this.generation
    return this.enqueue(() => this.reconcile(generation))
  }

  /**
   * Retry failed entries against the latest graph, including an unchanged revision.
   * @returns after retry settlement, with remaining errors in {@link state}.
   */
  retry(): Promise<void> {
    const generation = ++this.generation
    return this.enqueue(() => this.reconcile(generation))
  }

  /**
   * Replace one entry's code in the same queue as graph updates; duplicate revisions are ignored.
   * Entries missing after a failed import are reconciled; bootstrap replacement fails before teardown.
   * Ignored while the connected Host serves another release than the page's boot release.
   * @param id - Package id from a rebuilt frame.
   * @param rev - Opaque revision selecting the rebuilt artifact.
   * @returns after queued work; replacement errors reject, while per-package reconciliation errors remain in {@link state}.
   */
  reload(id: string, rev: string): Promise<void> {
    if (!this.release.matches) return Promise.resolve()
    this.desired = {
      ...this.desired,
      modules: this.desired.modules.map(row => row.id === id ? { ...row, rev } : row),
    }
    return this.enqueue(async () => {
      const desired = this.desired.modules.find(row => row.id === id)
      if (this.stopped || desired === undefined) return
      const entry = this.managed.get(id)
      if (entry === undefined) {
        this.modules.invalidate(id, desired.rev)
        await this.reconcile(this.generation)
        return
      }
      if (this.revisions.get(id) === rev && entry.fiber !== undefined) return
      if (this.reloadScheduled) return
      this.publish({ syncing: true, failures: this.snapshot.failures.filter(failure => failure.id !== id) })
      await this.replace(entry, id, rev, this.generation)
      this.publish({ syncing: false, failures: this.snapshot.failures })
    }, id)
  }

  /**
   * The synced Config object of a package's current plugin activation, as that activation's `apply` received it.
   * Each activation receives a new object, so the result changes when the plugin is replaced.
   * @param packageName - graph row id.
   * @returns the object, or undefined while no activation of the package is running.
   */
  resolveConfigByPackage(packageName: string): object | undefined {
    return this.synced.get(packageName)?.config
  }

  /** An activation's teardown begins: like a Host fiber that is no longer active, it receives no later values. */
  private releaseConfig(id: string): void {
    this.synced.get(id)?.release()
  }

  /**
   * Write each row's values into its package's current activation. A row absent from the graph keeps its values: its
   * entry is being removed, and removal releases the activation without writing to it.
   */
  private applyConfig(manifest: BootManifest): void {
    for (const row of manifest.plugins) {
      const values = row.config ?? {}
      const synced = this.synced.get(row.id)
      if (synced === undefined) this.synced.set(row.id, new SyncedConfigEntry(values))
      else synced.update(values)
    }
  }

  private publish(snapshot: ClientEntryState): void {
    this.snapshot = snapshot
    notifySubscribers(this.listeners, 'synchronization')
  }

  private enqueue(task: () => Promise<void>, subject = 'graph'): Promise<void> {
    const run = this.queue.then(task)
    // Each operation reports its own failure; later operations must still run.
    this.queue = run.then(() => undefined, (error: unknown) => {
      this.publish({ syncing: false, failures: [
        ...this.snapshot.failures.filter(failure => failure.id !== subject),
        { id: subject, message: failureText(error) },
      ] })
    })
    return run
  }

  private current(generation: number): boolean {
    return !this.stopped && generation === this.generation
  }

  /** Whether `id` is still in the latest desired manifest at this exact revision. */
  private stillWanted(id: string, rev: string): boolean {
    if (this.stopped) return false
    const row = this.desired.modules.find(candidate => candidate.id === id)
    return row !== undefined && row.rev === rev
  }

  /** Request a guarded page reload when bootstrap replacement cannot proceed in place. */
  private requestBootstrapReload(id: string, rev: string): void {
    if (this.stopped || this.reloadScheduled) return
    const reload = this.reloadPage ?? defaultBrowserReload()
    if (reload === undefined) return
    if (triggerGuardedBootstrapReload(`${id}@${rev}`, reload)) {
      this.reloadScheduled = true
    }
  }

  /** Keep ownership even when Loader rejects a module's plugin exports after inserting its entry. */
  private async create(loader: Loader, id: string): Promise<void> {
    const options = { name: id }
    const entryId = loader.ensureId(options)
    try {
      await loader.create(options)
    } finally {
      this.managed.set(id, loader.resolve(entryId))
    }
  }

  private async replace(entry: Entry, id: string, rev: string, generation: number): Promise<void> {
    if (this.reloadScheduled) return
    try {
      this.index.invalidateForReplacement(id, rev)
    } catch (error) {
      if (isBootstrapReloadError(error)) this.requestBootstrapReload(id, rev)
      throw error
    }
    await this.modules.prefetch(id)
    if (!this.current(generation) && !this.stillWanted(id, rev)) return
    if (this.reloadScheduled) return
    this.releaseConfig(id)
    await tearDownEntryFiber(entry)
    this.revisions.delete(id)
    this.index.releaseReplaced(id)
    // Once the old fiber is torn down, finish remounting whenever the latest desired
    // graph still wants this exact revision — even if an unrelated package bumped
    // `generation` during async teardown — so core entries like ui-renderer never strand unmounted.
    if (this.reloadScheduled || !this.stillWanted(id, rev)) return
    await this.modules.import(id, '', {})
    if (this.reloadScheduled || !this.stillWanted(id, rev)) return
    await entry.refresh()
    await entry.fiber?.await()
    if (entry.fiber === undefined) throw new Error(`client-modules: ${id} import failed (see console)`)
    this.revisions.set(id, rev)
  }

  private async reconcile(generation: number): Promise<void> {
    if (!this.current(generation) || this.reloadScheduled) return
    const loader = this.loader
    if (loader === undefined) throw new Error('client-modules: entries have not started')
    const manifest = this.desired
    this.publish({ syncing: true, failures: [] })
    const failures: { id: string; message: string }[] = []
    this.index.update(manifest, this.managed.keys())
    const wanted = new Set(manifest.plugins.map(row => row.id))
    for (const [id, entry] of this.managed) {
      if (wanted.has(id)) continue
      const fiber = entry.fiber
      this.releaseConfig(id)
      loader.remove(entry.id)
      this.managed.delete(id)
      this.revisions.delete(id)
      // Removed fibers no longer appear in Loader.getTasks().
      while (fiber?.inertia !== undefined) await fiber.inertia
    }
    // Recover any managed entry currently lacking a fiber (e.g. interrupted mid-teardown)
    // ahead of routine updates so a subsequent generation bump cannot starve its remount.
    const orderedRows = [
      ...manifest.modules.filter((row) => {
        const existing = this.managed.get(row.id)
        return existing !== undefined && existing.fiber === undefined
      }),
      ...manifest.modules.filter((row) => {
        const existing = this.managed.get(row.id)
        return existing === undefined || existing.fiber !== undefined
      }),
    ]
    for (const row of orderedRows) {
      if (!this.current(generation) || this.reloadScheduled) break
      try {
        const entry = this.managed.get(row.id)
        if (entry === undefined) {
          await this.modules.prefetch(row.id)
          if (!this.current(generation) || this.reloadScheduled) break
          await this.modules.import(row.id, '', {})
          if (!this.current(generation) || this.reloadScheduled) break
          await this.create(loader, row.id)
          this.revisions.set(row.id, row.rev)
        } else if (this.revisions.get(row.id) !== row.rev) {
          await this.replace(entry, row.id, row.rev, generation)
        } else if (entry.fiber === undefined) {
          await this.replace(entry, row.id, row.rev, generation)
        } else if (entry.fiber.state === FAILED) {
          // A retry with unchanged config is not a configuration change to persist.
          await entry.fiber.update(entry.options.config, true)
        }
      } catch (error) {
        failures.push({ id: row.id, message: failureText(error) })
      }
    }
    await loader.await()
    for (const [id, entry] of this.managed) {
      if (failures.some(failure => failure.id === id)) continue
      if (entry.fiber?.state === ACTIVE) continue
      try {
        if (entry.fiber === undefined) throw new Error(`client-modules: ${id} import failed (see console)`)
        await entry.fiber.await()
        failures.push({ id, message: isZhCopy() ? `客户端模块 ${id} 正在等待启用` : `Client module ${id} is waiting to activate` })
      } catch (error) {
        failures.push({ id, message: failureText(error) })
      }
    }
    this.index.prune([...loader.entries()].map(entry => entry.options.name))
    if (this.current(generation)) this.publish({ syncing: false, failures })
  }
}
