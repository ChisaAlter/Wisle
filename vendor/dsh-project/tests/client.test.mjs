import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(__dirname, '../client/client.js')
const clientSource = fs.readFileSync(clientPath, 'utf8')

const harnessRoot = path.resolve(__dirname, '../../deepseek-harness')
const clientRequire = createRequire(path.join(harnessRoot, 'packages/client/ui-conversation/package.json'))
const vendorRequire = createRequire(path.join(harnessRoot, 'package.json'))
const React = clientRequire('react')
const { JSDOM } = vendorRequire('jsdom')
const { act, createElement: h } = React
let createRoot = null

function makeBench(options = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3000',
    pretendToBeVisual: true,
  })
  const saved = Object.fromEntries(
    ['window', 'document', 'navigator', 'IS_REACT_ACT_ENVIRONMENT', 'ResizeObserver', 'EventSource', 'fetch'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  )

  const storage = new Map(Object.entries(options.localStorage || {}))
  Object.defineProperty(dom.window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)) },
      removeItem: (k) => { storage.delete(k) },
    },
  })

  const copiedTexts = []
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => { copiedTexts.push(text) } },
  })

  const resizeObservers = []
  let currentContainerWidth = options.containerWidth ?? 1200
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.elements = []
      this.disconnected = false
      resizeObservers.push(this)
    }
    observe(el) {
      this.elements.push(el)
      el.getBoundingClientRect = () => ({ width: currentContainerWidth, height: 800, left: 0, top: 0, right: currentContainerWidth, bottom: 800 })
      this.cb([{ target: el, contentRect: { width: currentContainerWidth, height: 800 } }])
    }
    disconnect() { this.disconnected = true }
    trigger(width) {
      currentContainerWidth = width
      for (const el of this.elements) {
        el.getBoundingClientRect = () => ({ width, height: 800, left: 0, top: 0, right: width, bottom: 800 })
      }
      this.cb([{ target: this.elements[0], contentRect: { width, height: 800 } }])
    }
  }

  const eventSources = []
  class FakeEventSource {
    constructor(url, init) {
      this.url = url
      this.init = init
      this.listeners = new Map()
      this.closed = false
      this.onerror = null
      eventSources.push(this)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    emit(type, data) {
      const set = this.listeners.get(type)
      if (!set) return
      for (const fn of [...set]) fn({ type, data: typeof data === 'string' ? data : JSON.stringify(data) })
    }
    fail() {
      if (typeof this.onerror === 'function') this.onerror(new Error('sse_error'))
    }
    close() { this.closed = true }
  }

  const projectsState = structuredClone(
    options.projects || [
      {
        id: 'p-11111111',
        name: 'Alpha Project',
        goal: 'Build v2 cleanly.',
        workspace: '/repo/alpha',
        autonomy: 'manual',
        concurrency: 3,
        paused: false,
        archived: false,
        worktreeIsolation: true,
        autoCompact: true,
        memoryBudget: 64000,
        model: 'deepseek/deepseek-reasoner',
        reasoningEffort: 'high',
        coordinatorSessionId: options.coordinatorSessionId ?? '',
        updatedAt: Date.now(),
        tasks: [
          {
            id: 't-run11111',
            title: 'Implement SSE backend',
            brief: 'Stream /projects-api/events',
            status: 'running',
            approved: true,
            childSessionId: 'sess-worker-1',
            childName: 'worker-sse',
            branch: 'project/t-run11111',
            worktreePath: '/tmp/wt/t-run11111',
            output: '',
            updatedAt: Date.now() - 1000,
          },
          {
            id: 't-rev22222',
            title: 'Audit diff endpoint',
            brief: 'Verify git diff parsing',
            status: 'review',
            approved: true,
            childSessionId: 'sess-worker-2',
            childName: 'worker-diff',
            output: 'All diff endpoints pass tests.',
            updatedAt: Date.now() - 2000,
          },
          {
            id: 't-fail3333',
            title: 'Fix flaky parser',
            brief: 'Check UTF-8 edges',
            status: 'failed',
            approved: true,
            output: 'Exit code 1',
            updatedAt: Date.now() - 3000,
          },
          {
            id: 't-que44444',
            title: 'Write docs',
            brief: 'Update handbook',
            status: 'queued',
            approved: false,
            output: '',
            updatedAt: Date.now() - 4000,
          },
          {
            id: 't-res55555',
            title: 'Bootstrap repo',
            brief: 'Initial scaffold',
            status: 'resolved',
            approved: true,
            output: 'Scaffold ready.',
            updatedAt: Date.now() - 5000,
          },
        ],
      },
      {
        id: 'p-22222222',
        name: 'Archived Legacy',
        goal: 'Old goal',
        workspace: '/repo/old',
        autonomy: 'auto',
        concurrency: 2,
        paused: false,
        archived: true,
        worktreeIsolation: false,
        autoCompact: true,
        memoryBudget: 64000,
        updatedAt: Date.now() - 10000,
        tasks: [],
      },
    ],
  )

  const memoryStore = structuredClone(
    options.memoryStore || {
      'p-11111111': {
        'architecture': {
          name: 'architecture',
          description: 'Core design notes',
          type: 'reference',
          modified: '2026-11-21T10:00:00.000Z',
          text: 'Use SSE and container-aware ResizeObserver.',
          stale: false,
        },
      },
    },
  )

  const diffStore = structuredClone(
    options.diffStore || {
      't-run11111': {
        available: true,
        branch: 'project/t-run11111',
        worktreePath: '/tmp/wt/t-run11111',
        baseRef: 'main',
        files: [{ path: 'lib/http.js', status: 'modified', additions: 12, deletions: 3 }],
        diff: '@@ -1,3 +1,5 @@\n-old\n+new\n context',
        truncated: false,
      },
    },
  )

  const apiCalls = []
  const intervals = []

  const summarizeProject = (p) => {
    const counts = { queued: 0, running: 0, review: 0, failed: 0, blocked: 0, resolved: 0 }
    for (const tk of p.tasks || []) counts[tk.status] = (counts[tk.status] || 0) + 1
    return {
      id: p.id,
      name: p.name,
      workspace: p.workspace,
      autonomy: p.autonomy,
      concurrency: p.concurrency,
      paused: p.paused,
      archived: p.archived,
      worktreeIsolation: p.worktreeIsolation,
      autoCompact: p.autoCompact,
      memoryBudget: p.memoryBudget,
      updatedAt: p.updatedAt,
      counts,
    }
  }

  const memoryPayloadFor = (pid) => {
    const map = memoryStore[pid] || {}
    const files = Object.values(map).map((f) => ({
      name: f.name,
      description: f.description,
      type: f.type,
      modified: f.modified,
      size: f.text.length,
      stale: Boolean(f.stale),
    }))
    const total = files.reduce((s, f) => s + f.size, 0)
    const proj = projectsState.find((p) => p.id === pid)
    return {
      files,
      indexFile: files.length
        ? { name: 'MEMORY.md', description: 'Generated index', type: 'index', modified: '2026-11-21T10:00:00.000Z', size: 120, readOnly: true, isIndex: true }
        : null,
      total,
      budget: (proj && proj.memoryBudget) || 64000,
    }
  }

  const fakeFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const parsedUrl = new URL(url, 'http://localhost:3000')
    const pathname = parsedUrl.pathname.replace(/^\/projects-api/, '') || '/'
    const body = init.body ? JSON.parse(init.body) : undefined
    apiCalls.push({ method, pathname, search: parsedUrl.search, headers: init.headers || {}, body })

    if (options.onApi) {
      const custom = await options.onApi({ method, pathname, search: parsedUrl.search, headers: init.headers || {}, body })
      if (custom) {
        return { ok: custom.status >= 200 && custom.status < 300, status: custom.status, json: async () => custom.body }
      }
    }

    const ok = (payload, status = 200) => ({ ok: true, status, json: async () => payload })
    const err = (status, message) => ({ ok: false, status, json: async () => ({ error: message }) })

    if (method === 'GET' && pathname === '/models') {
      if (options.modelsCatalog) return ok(options.modelsCatalog)
      return ok({
        models: [
          {
            id: 'deepseek/deepseek-reasoner',
            provider: 'deepseek',
            model: 'deepseek-reasoner',
            label: 'DeepSeek Reasoner',
            efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
          },
        ],
        enumerable: true,
        presets: [],
        presetsEnumerable: false,
      })
    }
    if (method === 'POST' && pathname === '/open-path') return ok({ ok: true })
    if (method === 'POST' && pathname === '/sessions/restore') return ok({ restored: true })
    if (method === 'GET' && pathname === '/projects') {
      return ok({ projects: projectsState.map(summarizeProject) })
    }
    if (method === 'POST' && pathname === '/projects') {
      const created = {
        id: `p-new${projectsState.length + 1}`,
        name: body.name,
        goal: body.goal || '',
        workspace: body.workspace || '',
        autonomy: body.autonomy || 'manual',
        concurrency: body.concurrency || 3,
        paused: false,
        archived: false,
        worktreeIsolation: Boolean(body.worktreeIsolation),
        autoCompact: true,
        memoryBudget: 64000,
        updatedAt: Date.now(),
        tasks: [],
      }
      projectsState.unshift(created)
      return ok({ project: summarizeProject(created) }, 201)
    }

    const projMatch = /^\/projects\/([^/]+)$/.exec(pathname)
    if (projMatch) {
      const projIdx = projectsState.findIndex((p) => p.id === projMatch[1])
      if (projIdx < 0) return err(404, 'project_not_found')
      const proj = projectsState[projIdx]
      if (method === 'GET') return ok({ project: structuredClone(proj), memory: memoryPayloadFor(proj.id) })
      if (method === 'PATCH') {
        Object.assign(proj, body, { updatedAt: Date.now() })
        return ok({ project: structuredClone(proj) })
      }
      if (method === 'DELETE') {
        const archive = parsedUrl.searchParams.get('archiveSessions') === '1' || body?.archiveSessions === true
        projectsState.splice(projIdx, 1)
        const archived = archive && proj.coordinatorSessionId ? [proj.coordinatorSessionId] : []
        return ok({ deleted: true, projectId: proj.id, stoppedTasks: [], archivedSessions: archived, worktrees: { removed: [], failed: [] } })
      }
    }

    const ensureCoordMatch = /^\/projects\/([^/]+)\/coordinator\/ensure$/.exec(pathname)
    if (ensureCoordMatch && method === 'POST') {
      const proj = projectsState.find((p) => p.id === ensureCoordMatch[1])
      if (!proj) return err(404, 'project_not_found')
      if (proj.archived && !proj.coordinatorSessionId) return err(409, 'project_archived')
      let created = false
      if (!proj.coordinatorSessionId) {
        const sid = `sess-coord-${createdSessions.length + 1}`
        createdSessions.push({ sid, opts: { cwd: proj.workspace || undefined, presentation: { owner: 'dsh-project', title: proj.name } } })
        proj.coordinatorSessionId = sid
        created = true
      }
      const archived = Array.isArray(options.archivedSessionIds) && options.archivedSessionIds.includes(proj.coordinatorSessionId)
      return ok({
        project: structuredClone(proj),
        coordinatorSessionId: proj.coordinatorSessionId,
        created,
        archived: body?.restore ? false : archived,
      })
    }

    const memPostMatch = /^\/projects\/([^/]+)\/memory$/.exec(pathname)
    if (memPostMatch && method === 'POST') {
      const pid = memPostMatch[1]
      if (!memoryStore[pid]) memoryStore[pid] = {}
      memoryStore[pid][body.name] = {
        name: body.name,
        description: body.description || '',
        type: body.type || 'reference',
        modified: new Date().toISOString(),
        text: body.text,
        stale: false,
      }
      return ok({ saved: true, name: body.name, size: body.text.length })
    }

    const memItemMatch = /^\/projects\/([^/]+)\/memory\/([^/]+)$/.exec(pathname)
    if (memItemMatch) {
      const pid = memItemMatch[1]
      const name = decodeURIComponent(memItemMatch[2])
      if (method === 'GET') {
        if (name === 'MEMORY.md') {
          return ok({ name: 'MEMORY.md', description: 'Generated index', type: 'index', modified: '2026-11-21T10:00:00.000Z', size: 120, text: '# Shared memory index\n· architecture', readOnly: true, isIndex: true, archived: false })
        }
        const item = memoryStore[pid] && memoryStore[pid][name]
        if (!item) return err(404, 'memory_file_not_found')
        return ok({ ...item, size: item.text.length, archived: false })
      }
      if (method === 'DELETE') {
        if (memoryStore[pid]) delete memoryStore[pid][name]
        return ok({ deleted: true, name })
      }
    }

    const taskApprove = /^\/projects\/([^/]+)\/tasks\/([^/]+)\/approve$/.exec(pathname)
    if (taskApprove && method === 'POST') {
      const proj = projectsState.find((p) => p.id === taskApprove[1])
      const task = proj && proj.tasks.find((tk) => tk.id === taskApprove[2])
      if (!task) return err(404, 'task_not_found')
      task.approved = true
      return ok({ task: structuredClone(task) })
    }

    const taskStop = /^\/projects\/([^/]+)\/tasks\/([^/]+)\/stop$/.exec(pathname)
    if (taskStop && method === 'POST') {
      const proj = projectsState.find((p) => p.id === taskStop[1])
      const task = proj && proj.tasks.find((tk) => tk.id === taskStop[2])
      if (!task) return err(404, 'task_not_found')
      task.status = 'blocked'
      task.stopReason = 'stopped_by_user'
      return ok({ stopped: true, task: structuredClone(task) })
    }

    const taskRetry = /^\/projects\/([^/]+)\/tasks\/([^/]+)\/retry$/.exec(pathname)
    if (taskRetry && method === 'POST') {
      const proj = projectsState.find((p) => p.id === taskRetry[1])
      const task = proj && proj.tasks.find((tk) => tk.id === taskRetry[2])
      if (!task) return err(404, 'task_not_found')
      task.status = 'queued'
      delete task.stopReason
      return ok({ retried: true, dispatched: Boolean(options.retryDispatches), task: structuredClone(task) })
    }

    const taskDiff = /^\/projects\/([^/]+)\/tasks\/([^/]+)\/diff$/.exec(pathname)
    if (taskDiff && method === 'GET') {
      return ok(diffStore[taskDiff[2]] || { available: true, files: [], diff: '', truncated: false })
    }

    const taskMerge = /^\/projects\/([^/]+)\/tasks\/([^/]+)\/worktree\/merge$/.exec(pathname)
    if (taskMerge && method === 'POST') {
      return ok({ merged: true })
    }

    const taskWtDel = /^\/projects\/([^/]+)\/tasks\/([^/]+)\/worktree$/.exec(pathname)
    if (taskWtDel && method === 'DELETE') {
      const proj = projectsState.find((p) => p.id === taskWtDel[1])
      const task = proj && proj.tasks.find((tk) => tk.id === taskWtDel[2])
      if (task) { delete task.branch; delete task.worktreePath }
      return ok({ cleaned: true })
    }

    const taskSingle = /^\/projects\/([^/]+)\/tasks\/([^/]+)$/.exec(pathname)
    if (taskSingle) {
      const proj = projectsState.find((p) => p.id === taskSingle[1])
      const idx = proj ? proj.tasks.findIndex((tk) => tk.id === taskSingle[2]) : -1
      if (idx < 0) return err(404, 'task_not_found')
      if (method === 'PATCH') {
        proj.tasks[idx].status = body.status
        return ok({ task: structuredClone(proj.tasks[idx]) })
      }
      if (method === 'DELETE') {
        const archive = parsedUrl.searchParams.get('session') === 'archive'
        const target = proj.tasks[idx]
        if (archive && target.status === 'running') {
          return err(409, 'refusing to archive: the worker is still running')
        }
        proj.tasks.splice(idx, 1)
        return ok({ deleted: true, session: archive && target.childSessionId ? { id: target.childSessionId, archived: true } : null })
      }
    }

    return err(404, `unhandled:${method}:${pathname}`)
  }

  const activeEventSource = options.disableEventSource ? undefined : FakeEventSource
  dom.window.EventSource = activeEventSource

  for (const [k, v] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: FakeResizeObserver,
    EventSource: activeEventSource,
    fetch: fakeFetch,
  })) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }
  if (!createRoot) {
    createRoot = clientRequire('react-dom/client').createRoot
  }

  let loadedModule = null
  dom.window.__ModuleLoader__ = { load: (mod) => { loadedModule = mod } }

  const sandbox = {
    window: dom.window,
    document: dom.window.document,
    globalThis,
    console,
    URL,
    EventSource: activeEventSource,
    ResizeObserver: FakeResizeObserver,
    fetch: fakeFetch,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { intervals.push(ms); return setInterval(fn, ms) },
    clearInterval,
  }
  vm.runInNewContext(clientSource, sandbox, { filename: clientPath })

  const Button = React.forwardRef(function MockButton({ variant, size, shape, icon, loading, feedback, children, ...rest }, ref) {
    return h('button', { type: 'button', ref, ...rest, disabled: rest.disabled || loading }, icon, children)
  })
  const Input = React.forwardRef(function MockInput({ variant, icon, ...rest }, ref) {
    return h('input', { ref, ...rest })
  })
  const Modal = ({ open, onClose, title, description, closeLabel, children, footer, headless }) =>
    !open
      ? null
      : h(
          'div',
          { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          headless
            ? children
            : h(
                React.Fragment,
                null,
                h('h2', null, title),
                description && h('p', null, description),
                closeLabel && h('button', { type: 'button', 'aria-label': closeLabel, onClick: onClose }, closeLabel),
                children,
                footer,
              ),
        )
  const Pill = ({ active, onClick, children, ...rest }) =>
    onClick ? h('button', { type: 'button', 'aria-pressed': active ? 'true' : 'false', onClick, ...rest }, children) : h('span', rest, children)
  const SegmentedTabs = ({ items, value, onChange, label, className }) =>
    h(
      'div',
      { role: 'tablist', 'aria-label': label, className },
      items.map((item) =>
        h('button', {
          key: item.value,
          id: item.id,
          type: 'button',
          role: 'tab',
          'aria-selected': value === item.value ? 'true' : 'false',
          'aria-controls': item.panelId,
          onClick: () => onChange(item.value),
        }, item.label),
      ),
    )
  const SegmentedControl = ({ id, options: opts, value, onChange, label, disabled }) =>
    h(
      'div',
      { role: 'tablist', 'aria-label': label },
      (opts || []).map((opt) =>
        h('button', {
          key: opt.value,
          id: `${id}-${opt.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': value === opt.value ? 'true' : 'false',
          disabled: disabled || opt.disabled,
          onClick: () => onChange(opt.value),
        }, opt.label),
      ),
    )
  const Switch = ({ checked, onChange, label, disabled }) =>
    h('button', { type: 'button', role: 'switch', 'aria-checked': checked ? 'true' : 'false', 'aria-label': label, disabled, onClick: () => onChange(!checked) })
  const StateDot = ({ state }) => h('span', { 'data-state-dot': state })
  const Tag = ({ tone, children }) => h('span', { 'data-tag-tone': tone }, children)
  const Tooltip = ({ label, children }) => children
  const Toast = ({ text, tone, holdMs, actions }) =>
    h(
      'div',
      { role: 'alert', 'data-toast': 'true', 'data-tone': tone || '', 'data-hold-ms': String(holdMs) },
      h('span', null, text),
      Array.isArray(actions) &&
        actions.map((action) =>
          h('button', { key: action.label, type: 'button', onClick: action.onClick }, action.label),
        ),
    )

  const mockPrimitives = { Button, Input, Modal, Pill, SegmentedTabs, SegmentedControl, Switch, StateDot, Tag, Tooltip, Toast, ...(options.primitivesOverrides || {}) }

  const plugin = loadedModule.factory((id) => {
    if (id === 'react') return React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return mockPrimitives
    throw new Error(`Unexpected require: ${id}`)
  })

  const slotInjections = []
  const registeredSlots = new Map()
  const registeredLocales = new Map()
  const createdSessions = []
  const retainedSessions = []
  const releasedSessions = []
  const promptCalls = []
  const unarchivedSessions = []

  const ctx = {
    effect: (fn) => { fn() },
    locale: {
      getLocale: () => ({ active: options.locale || 'zh' }),
      register: (ns, dicts) => { registeredLocales.set(ns, dicts); return () => {} },
    },
    slots: {
      inject: (name, cb) => {
        slotInjections.push(name)
        cb()
      },
      register: (meta, component) => {
        registeredSlots.set(`${meta.name}:${meta.key || meta.id || 'default'}`, { meta, component })
        return () => {}
      },
    },
    get: (service) => {
      if (service === 'uiWorkspace') {
        return {
          selectDirectory: async () => options.pickedDir ?? '/picked/dir',
          pickDirectory: async () => options.pickedDir ?? '/picked/dir',
          unarchiveSession: async (sid) => { unarchivedSessions.push(sid) },
        }
      }
      if (service === 'sessions') {
        return {
          create: async (opts) => {
            const sid = `sess-coord-${createdSessions.length + 1}`
            createdSessions.push({ sid, opts })
            return sid
          },
          retain: (target, opts) => {
            const ref = {
              target,
              opts,
              ready: Promise.resolve(),
              released: false,
              release: () => { ref.released = true; releasedSessions.push(target) },
              binding: {
                session: {
                  prompt: async (blocks, mode) => {
                    promptCalls.push({ target, blocks, mode })
                    if (options.rejectPrompt) return { ok: false, error: { message: 'prompt_denied' } }
                    return { ok: true }
                  },
                },
              },
            }
            retainedSessions.push(ref)
            return ref
          },
        }
      }
      return undefined
    },
  }

  plugin.apply(ctx)

  const container = dom.window.document.querySelector('main')
  const root = createRoot(container)
  const factoryCalls = []

  const SessionProvider = ({ session, children }) =>
    h('div', { 'data-session-provider': typeof session?.target === 'string' ? session.target : JSON.stringify(session?.target) }, children)

  const renderSlot = (slotName, slotProps) => {
    const entry = registeredSlots.get(`${slotName}:default`)
    if (!entry) return null
    return h(entry.component, {
      ...slotProps,
      sessionId: 'sess-mock',
      useSession: (sel) => sel({ blank: false, awaitingFirstTurn: false, running: false, openState: 'open' }),
      useSessions: (sel) => sel({ byId: {} }),
      renderFactorySlot: (name, args, opts) => {
        factoryCalls.push({ name, args, opts })
        const Views = opts && opts.slots && opts.slots.views
        return h('div', { 'data-embedded-conv': args.variant }, Views ? h(Views, { renderSlot: (n, p) => h('div', { 'data-conv-view': `${n}:${p.view}` }) }) : null)
      },
    })
  }

  const mountPage = async () => {
    const mainEntry = registeredSlots.get('main:projects')
    await act(async () => {
      root.render(
        h(mainEntry.component, {
          SessionProvider,
          renderSlot,
          useWorkspaces: (sel) => sel({ archivedSessionIds: options.archivedSessionIds || [] }),
        }),
      )
    })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }

  const cleanup = async () => {
    await act(async () => { root.unmount() })
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
    dom.window.close()
  }

  return {
    dom,
    container,
    loadedModule,
    plugin,
    slotInjections,
    registeredSlots,
    registeredLocales,
    resizeObservers,
    eventSources,
    apiCalls,
    intervals,
    projectsState,
    createdSessions,
    retainedSessions,
    releasedSessions,
    promptCalls,
    unarchivedSessions,
    factoryCalls,
    copiedTexts,
    storage,
    mountPage,
    cleanup,
  }
}

const plain = (value) => JSON.parse(JSON.stringify(value))

function setControlValue(dom, el, value) {
  const proto = el.tagName === 'TEXTAREA'
    ? dom.window.HTMLTextAreaElement.prototype
    : dom.window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
}

test('contract: module id, strictly 4 slots, zero legacy hooks, zero hardcoded colors or forbidden CSS', async () => {
  const b = makeBench()
  try {
    assert.equal(b.loadedModule.id, 'dsh-project')
    assert.deepEqual(plain(b.plugin.inject), ['slots', 'locale', 'uiWorkspace', 'sessions'])
    assert.deepEqual(plain(b.slotInjections), ['sidebar.panellist', 'main', 'projects.conversation', 'tool.call.toolview'])
    assert.equal(b.registeredSlots.size, 4)

    const sidebar = b.registeredSlots.get('sidebar.panellist:projects')
    assert.equal(sidebar.meta.order, 30)
    assert.equal(sidebar.meta.label(), '项目')

    const main = b.registeredSlots.get('main:projects')
    assert.deepEqual(plain(main.meta.children), { 'projects.conversation': { kind: 'single', scope: 'session' } })

    const tool = b.registeredSlots.get('tool.call.toolview:projects_dispatch')
    assert.ok(tool)

    // Bilingual dictionary symmetry
    const dicts = b.registeredLocales.get('dsh-project')
    assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())

    // Forbidden legacy patterns & design-language CSS checks
    assert.doesNotMatch(clientSource, /registerSessionNavigation/)
    assert.doesNotMatch(clientSource, /dsh-project-task-rail/)
    assert.doesNotMatch(clientSource, /window\.confirm/)
    assert.doesNotMatch(clientSource, /window\.innerWidth/)
    assert.doesNotMatch(clientSource, /::-webkit-scrollbar/)
    assert.doesNotMatch(clientSource, /\[data-ds-dark-theme\]|\[data-theme|prefers-color-scheme/)

    const cssBlocks = [...clientSource.matchAll(/const (?:DISPATCH_SHARED_CSS|PAGE_CSS) = `([\s\S]*?)`/g)].map((m) => m[1]).join('\n')
    assert.ok(cssBlocks.length > 500)
    assert.doesNotMatch(cssBlocks, /#[0-9a-fA-F]{3,8}\b/)
    assert.doesNotMatch(cssBlocks, /\brgba?\s*\(|\bhsla?\s*\(/i)
    assert.doesNotMatch(clientSource, /pj-modal-solid/)
    assert.doesNotMatch(clientSource, /holdMs:\s*null/)
    assert.doesNotMatch(clientSource, /The board of the DSH project/)
    assert.doesNotMatch(clientSource, /启动协调者/)
    assert.match(cssBlocks, /\.pj-textarea,\.pj-select\{[^}]*box-sizing:border-box;width:100%;max-width:100%;min-width:0/)
    assert.match(cssBlocks, /\.pj-field-row > button\{flex:none;white-space:nowrap\}/)
  } finally {
    await b.cleanup()
  }
})

test('narrow container (600px) uses glass overlay tasks drawer and wide in-stage task detail without squeezing main stage', async () => {
  const b = makeBench({ containerWidth: 600 })
  try {
    await b.mountPage()
    // Below EXEC_DOCK_MIN (680px), tasks drawer stays closed in auto mode so main stage keeps full width
    assert.equal(b.container.querySelector('[data-projects-tasks-panel]'), null)
    assert.equal(b.container.querySelector('.pj-list'), null)

    // Toggle tasks drawer open -> renders as glass overlay (.pj-exec-overlay)
    const toggleBtn = b.container.querySelector('button.pj-tasks-toggle')
    assert.ok(toggleBtn)
    await act(async () => { toggleBtn.click() })
    const overlay = b.container.querySelector('.pj-exec.pj-exec-overlay')
    assert.ok(overlay)

    // Clicking a task card inside the overlay auto-closes the overlay and drills in inside wide .pj-stage
    const runCard = [...overlay.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Implement SSE backend'))
    assert.ok(runCard)
    await act(async () => { runCard.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })

    assert.ok(b.container.querySelector('.pj-stage [data-projects-task-detail]'), 'task detail must render in wide .pj-stage')
    assert.equal(b.container.querySelector('.pj-exec.pj-exec-overlay'), null, 'overlay must close when selecting a task')

    // Closing detail returns cleanly to coordinator conversation
    const backBtn = [...b.container.querySelectorAll('.pj-detail-bar button')].find((el) => el.textContent.includes('返回协调者'))
    assert.ok(backBtn)
    await act(async () => { backBtn.click() })
    assert.ok(b.container.querySelector('.pj-stage [data-embedded-conv="embedded"]'))
  } finally {
    await b.cleanup()
  }
})

test('container-aware ResizeObserver folding (never window.innerWidth) and width persistence', async () => {
  const b = makeBench({ containerWidth: 1200 })
  try {
    await b.mountPage()
    assert.equal(b.resizeObservers.length, 1)
    assert.ok(b.container.querySelector('[data-projects-tasks-panel="true"]'))
    assert.equal(b.container.querySelectorAll('[role="separator"]').length, 1)

    // Keyboard resizer nudge persists width
    const sep = b.container.querySelector('[role="separator"]')
    assert.ok(sep)
    await act(async () => {
      sep.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    assert.ok(Number(b.storage.get('projects.execWidth')) > 0)

    // Shrink container below EXEC_DOCK_MIN (680px): tasks panel closes in auto mode
    await act(async () => { b.resizeObservers[0].trigger(580) })
    assert.equal(b.container.querySelector('[data-projects-tasks-panel]'), null)

    // Explicit toggle opens overlay drawer without crushing main stage
    const toggleBtn = b.container.querySelector('button.pj-tasks-toggle')
    assert.ok(toggleBtn)
    await act(async () => { toggleBtn.click() })
    assert.ok(b.container.querySelector('.pj-exec.pj-exec-overlay'))
  } finally {
    await b.cleanup()
  }
})

test('SSE real-time EventSource updates and reconnect recovery (zero 4s blind polling)', async () => {
  const b = makeBench()
  try {
    await b.mountPage()
    assert.equal(b.intervals.length, 0, 'must not register blind setInterval polling')
    assert.equal(b.eventSources.length, 1)
    assert.equal(b.eventSources[0].url, '/projects-api/events')
    assert.deepEqual(plain(b.eventSources[0].init), { withCredentials: true })

    // Mutate backend task and push SSE update event
    b.projectsState[0].tasks[0].status = 'review'
    b.projectsState[0].tasks[0].output = 'SSE push delivered!'
    await act(async () => {
      b.eventSources[0].emit('open', {})
      b.eventSources[0].emit('update', { type: 'task:updated', projectId: 'p-11111111', taskId: 't-run11111', ts: Date.now() })
      await new Promise((r) => setTimeout(r, 120))
    })
    assert.match(b.container.textContent, /SSE push delivered!/)

    // Disconnect triggers reconnect
    await act(async () => {
      b.eventSources[0].fail()
      await new Promise((r) => setTimeout(r, 1100))
    })
    assert.equal(b.eventSources.length, 2)
  } finally {
    await b.cleanup()
  }
})

test('coordinator lifecycle: auto-ensure isolated session (zero English prompt), embed real session, workspace/autonomy/pause header pills', async () => {
  const b = makeBench()
  try {
    await b.mountPage()
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })

    // Entering project auto-calls POST /coordinator/ensure and embeds native conversation with zero English prompt!
    assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/projects/p-11111111/coordinator/ensure'))
    assert.equal(b.createdSessions.length, 1)
    assert.equal(b.createdSessions[0].opts.cwd, '/repo/alpha')
    assert.equal(b.createdSessions[0].opts.presentation?.owner, 'dsh-project')
    assert.equal(b.promptCalls.length, 0, 'must never auto-send English starter prompt')
    assert.ok(b.container.querySelector('[data-embedded-conv="embedded"]'))
    assert.ok(b.container.querySelector('[data-conv-view="conversation.session:chat"]'))

    // Click workspace path pill -> POST /projects-api/open-path
    const wsPill = b.container.querySelector('button.pj-ws-pill')
    assert.ok(wsPill)
    await act(async () => { wsPill.click() })
    const openCall = b.apiCalls.find((c) => c.pathname === '/open-path')
    assert.ok(openCall)
    assert.equal(openCall.headers['x-projects-api'], '1')
    assert.equal(openCall.body.path, '/repo/alpha')

    // One-click autonomy & pause pills
    const autonomyBtn = b.container.querySelector('button[aria-label="派发模式"]')
    await act(async () => { autonomyBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'PATCH' && c.body?.autonomy === 'auto'))

    const pauseBtn = b.container.querySelector('button[aria-label="暂停派发"]')
    await act(async () => { pauseBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'PATCH' && c.body?.paused === true))
  } finally {
    await b.cleanup()
  }
})

test('new project modal via topbar switcher, settings general/memory modals, and in-app discard confirm modal', async () => {
  const b = makeBench({ pickedDir: '/picked/new-workspace' })
  try {
    await b.mountPage()

    // Open New Project modal via topbar project switcher menu
    const switcherBtn = b.container.querySelector('button[aria-label="切换项目"]')
    assert.ok(switcherBtn)
    await act(async () => { switcherBtn.click() })
    const newItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('新建项目'))
    assert.ok(newItem)
    await act(async () => { newItem.click() })
    const dialog = b.container.querySelector('[role="dialog"][aria-label="新建项目"]')
    assert.ok(dialog)

    const nameInput = dialog.querySelector('input[aria-label="项目名称"]')
    const autoTab = [...dialog.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('自动并行'))
    const wtSwitch = dialog.querySelector('button[role="switch"]')
    const pickBtn = [...dialog.querySelectorAll('button')].find((el) => el.textContent.includes('选择文件夹'))
    const createBtn = [...dialog.querySelectorAll('button')].find((el) => el.textContent.includes('创建项目'))

    await act(async () => {
      setControlValue(b.dom, nameInput, 'Gamma Project')
      autoTab.click()
      wtSwitch.click()
    })
    await act(async () => {
      pickBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      createBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })

    const postCall = b.apiCalls.find((c) => c.method === 'POST' && c.pathname === '/projects')
    assert.ok(postCall, `expected POST /projects, got calls=${JSON.stringify(b.apiCalls.map(c => c.method + ' ' + c.pathname))}, toast=${b.container.querySelector('[data-toast]')?.textContent}`)
    assert.equal(postCall.body.name, 'Gamma Project')
    assert.equal(postCall.body.workspace, '/picked/new-workspace')
    assert.equal(postCall.body.autonomy, 'auto')
    assert.equal(postCall.body.worktreeIsolation, true)

    // Switch back to Alpha Project via topbar switcher, open Settings, verify Shared Memory tab & MEMORY.md read-only preview
    await act(async () => { b.container.querySelector('button[aria-label="切换项目"]').click() })
    const alphaItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('Alpha Project'))
    assert.ok(alphaItem)
    await act(async () => { alphaItem.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })

    const settingsBtn = b.container.querySelector('button[aria-label="项目设置"]')
    await act(async () => { settingsBtn.click() })

    // Mark instructions dirty, switch to Shared Memory nav inside Settings
    const goalArea = b.container.querySelector('textarea[aria-label="项目指令"]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(b.dom.window.HTMLTextAreaElement.prototype, 'value').set.call(goalArea, 'Modified unsaved goal')
      goalArea.dispatchEvent(new b.dom.window.Event('input', { bubbles: true }))
    })

    const memNav = [...b.container.querySelectorAll('.pj-settings-nav-btn')].find((el) => el.textContent.includes('共享记忆'))
    await act(async () => { memNav.click() })
    assert.ok(b.container.querySelector('[role="progressbar"]'))

    // Click MEMORY.md -> read-only preview (no edit/delete buttons)
    const indexRow = [...b.container.querySelectorAll('.pj-memory-row')].find((el) => el.textContent.includes('MEMORY.md'))
    assert.ok(indexRow)
    await act(async () => { indexRow.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    const previewDlg = b.container.querySelector('[role="dialog"][aria-label="MEMORY.md"]')
    assert.ok(previewDlg)
    assert.equal([...previewDlg.querySelectorAll('button')].some((el) => el.textContent.includes('删除主题')), false)

    // Close preview & settings, then try switching to Gamma -> in-app ConfirmModal opens
    const closePreview = previewDlg.querySelector('button[aria-label="关闭"]')
    await act(async () => { closePreview.click() })
    const closeSettings = b.container.querySelector('.pj-settings-head button[aria-label="关闭"]')
    await act(async () => { closeSettings.click() })

    await act(async () => { b.container.querySelector('button[aria-label="切换项目"]').click() })
    const gammaItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('Gamma Project'))
    assert.ok(gammaItem)
    await act(async () => { gammaItem.click() })
    const discardDlg = b.container.querySelector('[role="dialog"][aria-label="放弃未保存修改？"]')
    assert.ok(discardDlg, 'must show in-app discard confirmation modal instead of window.confirm')
  } finally {
    await b.cleanup()
  }
})

test('threads 5 groups, approve/stop/retry/resolve, right-click 2-step delete, detail Chat & Diff tabs, and dispatch card jump', async () => {
  const b = makeBench({ coordinatorSessionId: 'sess-coord-main' })
  try {
    await b.mountPage()

    // 5 groups exist and Resolved is collapsed by default
    const groupButtons = [...b.container.querySelectorAll('.pj-group-btn')]
    assert.equal(groupButtons.length, 5)
    assert.equal(groupButtons[4].getAttribute('aria-expanded'), 'false')

    // Quick Approve on queued unapproved task
    const approveBtn = [...b.container.querySelectorAll('.pj-task-quick button')].find((el) => el.textContent === '批准')
    assert.ok(approveBtn)
    await act(async () => { approveBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/projects/p-11111111/tasks/t-que44444/approve'))

    // Right-click failed task -> Retry
    const failedCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Fix flaky parser'))
    await act(async () => {
      failedCard.dispatchEvent(new b.dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }))
    })
    const retryMenuItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('重试'))
    assert.ok(retryMenuItem)
    await act(async () => { retryMenuItem.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/projects/p-11111111/tasks/t-fail3333/retry'))

    // Right-click review task -> untimed DeleteTaskModal with Delete & Archive Session (zero lockout sleep)
    const reviewCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Audit diff endpoint'))
    await act(async () => {
      reviewCard.dispatchEvent(new b.dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }))
    })
    const delMenuItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('删除'))
    assert.ok(delMenuItem)
    await act(async () => { delMenuItem.click() })
    const delDlg = b.container.querySelector('[role="dialog"][aria-label*="Audit diff endpoint"]')
    assert.ok(delDlg, 'Delete must open untimed confirmation modal')
    const archiveSwitch = delDlg.querySelector('[role="switch"]')
    assert.ok(archiveSwitch, 'task with childSessionId must expose archive session toggle')
    await act(async () => { archiveSwitch.click() })
    const confirmArchiveBtn = [...delDlg.querySelectorAll('button')].find((el) => el.textContent === '删除并归档会话')
    assert.ok(confirmArchiveBtn)
    await act(async () => { confirmArchiveBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'DELETE' && c.pathname === '/projects/p-11111111/tasks/t-rev22222' && c.search === '?session=archive'))

    // Click running task card -> opens Master-Detail with native worker conversation + Diff tab
    const runCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Implement SSE backend'))
    assert.ok(runCard)
    await act(async () => { runCard.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })

    // Verify coordinator and worker retained with conversation facet enabled so durable user bubbles stay visible
    assert.ok(
      b.retainedSessions.some(
        (r) =>
          r.target === 'sess-coord-main' &&
          r.opts?.source === 'projects' &&
          r.opts?.facets?.conversation === true,
      ),
      'Coordinator retain must request conversation facet',
    )
    assert.ok(
      b.retainedSessions.some(
        (r) =>
          typeof r.target === 'object' &&
          r.target.childSessionId === 'sess-worker-1' &&
          r.target.parentSessionId === 'sess-coord-main' &&
          r.target.mode === 'continuable' &&
          r.opts?.source === 'projects' &&
          r.opts?.facets?.conversation === true,
      ),
      'Worker retain must request conversation facet',
    )
    assert.ok(b.container.querySelector('.pj-drawer-tabs'), 'Drawer SegmentedTabs must carry .pj-drawer-tabs class')
    assert.ok(b.container.querySelector('.pj-detail-tabs'), 'Detail SegmentedTabs must carry .pj-detail-tabs class')
    assert.ok(b.container.querySelectorAll('.pj-topbar-pill').length >= 3, 'Topbar pills must share 28px .pj-topbar-pill class')

    // Copy branch name
    const copyBranchBtn = b.container.querySelector('button[aria-label="复制分支名"]')
    assert.ok(copyBranchBtn)
    await act(async () => { copyBranchBtn.click() })
    assert.deepEqual(b.copiedTexts, ['project/t-run11111'])

    // Switch to Diff tab -> renders file list + unified diff + Merge/Cleanup buttons
    const diffTab = b.container.querySelector('#pj-tab-diff')
    assert.ok(diffTab)
    await act(async () => { diffTab.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    assert.match(b.container.textContent, /lib\/http\.js/)
    assert.match(b.container.textContent, /\+12/)

    // Merge worktree triggers ConfirmModal -> POST .../worktree/merge
    const mergeBtn = [...b.container.querySelectorAll('button')].find((el) => el.textContent === '合并到主分支')
    assert.ok(mergeBtn)
    await act(async () => { mergeBtn.click() })
    const mergeDlg = b.container.querySelector('[role="dialog"][aria-label="合并工作树到主分支？"]')
    assert.ok(mergeDlg)
    const confirmMerge = [...mergeDlg.querySelectorAll('button')].find((el) => el.textContent === '合并到主分支')
    await act(async () => { confirmMerge.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/projects/p-11111111/tasks/t-run11111/worktree/merge'))

    // Stop running task from detail header
    const stopBtn = [...b.container.querySelectorAll('.pj-detail-bar button')].find((el) => el.textContent.includes('停止'))
    assert.ok(stopBtn)
    await act(async () => { stopBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/projects/p-11111111/tasks/t-run11111/stop'))

    // Close detail -> releases worker session ref
    const backBtn = [...b.container.querySelectorAll('.pj-detail-bar button')].find((el) => el.textContent.includes('返回协调者'))
    assert.ok(backBtn)
    await act(async () => { backBtn.click() })
    assert.ok(b.releasedSessions.some((r) => typeof r === 'object' && r.childSessionId === 'sess-worker-1'))

    // In-chat projects_dispatch card click jumps straight into wide task detail
    const toolEntry = b.registeredSlots.get('tool.call.toolview:projects_dispatch')
    const injected = toolEntry.meta.inject()
    const toolHost = b.dom.window.document.createElement('div')
    b.dom.window.document.body.appendChild(toolHost)
    const toolRoot = createRoot(toolHost)
    try {
      await act(async () => {
        toolRoot.render(
          h(toolEntry.component, {
            ...injected,
            phase: 'result',
            block: {
              args: { text: (k) => (k === 'project_id' ? 'p-11111111' : k === 'task_id' ? 't-run11111' : '') },
              content: [{ type: 'text', text: 'Dispatched task t-run11111' }],
            },
          }),
        )
      })
      const dispatchBtn = toolHost.querySelector('.pj-dispatch-card')
      assert.ok(dispatchBtn)
      assert.match(dispatchBtn.textContent, /Implement SSE backend/)
      await act(async () => { dispatchBtn.click() })
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      assert.ok(b.container.querySelector('.pj-stage [data-projects-task-detail]'), 'clicking projects_dispatch card must open wide task detail')
    } finally {
      await act(async () => { toolRoot.unmount() })
    }
  } finally {
    await b.cleanup()
  }
})

test('threads search, filter popover, 409 running archive refusal, memory CRUD, archive toggle, and free-text model fallback', async () => {
  const b = makeBench({
    coordinatorSessionId: 'sess-coord-arch',
    archivedSessionIds: ['sess-coord-arch'],
    modelsCatalog: { models: [], enumerable: false, presets: [], presetsEnumerable: false },
  })
  try {
    await b.mountPage()

    // Archived coordinator banner renders and Restore triggers unarchiveSession
    assert.match(b.container.textContent, /协调者会话已归档/)
    const restoreBtn = [...b.container.querySelectorAll('.pj-banner button')].find((el) => el.textContent.includes('恢复会话'))
    assert.ok(restoreBtn)
    await act(async () => { restoreBtn.click() })
    assert.ok(b.unarchivedSessions.includes('sess-coord-arch'))

    // Search unfolds, filters by title/summary, and clears on close
    const searchToggle = b.container.querySelector('button[aria-label="搜索任务"]')
    await act(async () => { searchToggle.click() })
    const searchInput = b.container.querySelector('input[aria-label="搜索任务"]')
    assert.ok(searchInput)
    await act(async () => { setControlValue(b.dom, searchInput, 'flaky') })
    assert.equal(b.container.querySelectorAll('.pj-task-card').length, 1)
    await act(async () => { searchToggle.click() })
    assert.equal(b.container.querySelector('input[aria-label="搜索任务"]'), null)
    assert.ok(b.container.querySelectorAll('.pj-task-card').length >= 4)

    // Filter popover hides Running group and restores via Show all groups
    const filterBtn = b.container.querySelector('button[aria-label="筛选分组"]')
    await act(async () => { filterBtn.click() })
    const runCheck = [...b.container.querySelectorAll('[role="menuitemcheckbox"]')].find((el) => el.textContent.includes('执行中'))
    assert.ok(runCheck)
    await act(async () => { runCheck.click() })
    assert.equal(b.container.querySelectorAll('.pj-group-btn').length, 4)
    const showAll = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('显示全部分组'))
    assert.ok(showAll)
    await act(async () => { showAll.click() })
    assert.equal(b.container.querySelectorAll('.pj-group-btn').length, 5)

    // Right-click running task -> Delete and archive session via untimed modal -> 409 keeps task on board & shows toast
    const runCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Implement SSE backend'))
    await act(async () => {
      runCard.dispatchEvent(new b.dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const delItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('删除'))
    await act(async () => { delItem.click() })
    const delRunDlg = b.container.querySelector('[role="dialog"][aria-label*="Implement SSE backend"]')
    assert.ok(delRunDlg)
    const runArchiveSwitch = delRunDlg.querySelector('[role="switch"]')
    assert.ok(runArchiveSwitch)
    await act(async () => { runArchiveSwitch.click() })
    const confirmRunArchive = [...delRunDlg.querySelectorAll('button')].find((el) => el.textContent === '删除并归档会话')
    assert.ok(confirmRunArchive)
    await act(async () => {
      confirmRunArchive.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.match(b.container.querySelector('[data-toast]')?.textContent || '', /执行者仍在运行/)
    assert.ok(b.projectsState[0].tasks.some((tk) => tk.id === 't-run11111'), '409 must keep running task')
    const closeDelRunDlg = delRunDlg.querySelector('button[aria-label="关闭"]')
    if (closeDelRunDlg) await act(async () => { closeDelRunDlg.click() })

    // Settings: free-text model fallback + 2-step Archive project + Memory create/edit/delete
    const settingsBtn = b.container.querySelector('button[aria-label="项目设置"]')
    await act(async () => { settingsBtn.click() })
    assert.ok(b.container.querySelector('input[aria-label="默认模型"]'), 'non-enumerable catalog must degrade to free-text input')

    // 2-step archive project
    const archiveBtn = [...b.container.querySelectorAll('button')].find((el) => el.textContent === '归档项目')
    await act(async () => { archiveBtn.click() })
    const confirmArchiveBtn = [...b.container.querySelectorAll('button')].find((el) => el.textContent === '确认归档')
    assert.ok(confirmArchiveBtn)
    await act(async () => { confirmArchiveBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'PATCH' && c.body?.archived === true))

    // Switch to Shared Memory -> create topic -> delete topic
    const memNav = [...b.container.querySelectorAll('.pj-settings-nav-btn')].find((el) => el.textContent.includes('共享记忆'))
    await act(async () => { memNav.click() })
    const newTopicBtn = [...b.container.querySelectorAll('button')].find((el) => el.textContent.includes('新建主题'))
    await act(async () => { newTopicBtn.click() })
    const editorDlg = b.container.querySelector('[role="dialog"][aria-label="新建主题"]')
    assert.ok(editorDlg)
    await act(async () => {
      setControlValue(b.dom, editorDlg.querySelector('input[aria-label="主题标识"]'), 'release-notes')
      setControlValue(b.dom, editorDlg.querySelector('textarea[aria-label="正文内容"]'), 'Cut v2 cleanly.')
    })
    const saveTopicBtn = [...editorDlg.querySelectorAll('button')].find((el) => el.textContent === '保存')
    await act(async () => {
      saveTopicBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/projects/p-11111111/memory' && c.body?.name === 'release-notes'))

    // Preview & 2-step delete created topic
    const topicRow = [...b.container.querySelectorAll('.pj-memory-row')].find((el) => el.textContent.includes('release-notes'))
    assert.ok(topicRow)
    await act(async () => {
      topicRow.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const previewDlg = b.container.querySelector('[role="dialog"][aria-label="release-notes"]')
    assert.ok(previewDlg)
    const delTopicBtn = [...previewDlg.querySelectorAll('button')].find((el) => el.textContent === '删除主题')
    await act(async () => { delTopicBtn.click() })
    const delTopicConfirm = [...previewDlg.querySelectorAll('button')].find((el) => el.textContent === '确认删除')
    assert.ok(delTopicConfirm)
    await act(async () => {
      delTopicConfirm.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.ok(b.apiCalls.some((c) => c.method === 'DELETE' && c.pathname === '/projects/p-11111111/memory/release-notes'))
  } finally {
    await b.cleanup()
  }
})

test('memory search debounces across identical SSE updates, re-queries on real content change, and falls back to latest memory on 500', async () => {
  let failMemorySearch = false
  let extraMatches = []
  const baseFiles = [
    { name: 'csrf-guide', description: 'CSRF defense notes', type: 'reference', modified: '2026-11-21T10:00:00.000Z', text: 'Always verify CSRF token.' },
  ]
  const b = makeBench({
    memoryStore: {
      'p-11111111': Object.fromEntries(baseFiles.map((f) => [f.name, structuredClone(f)])),
    },
    onApi({ method, pathname, search }) {
      if (method === 'GET' && pathname === '/projects/p-11111111/memory' && new URLSearchParams(search).has('q')) {
        if (failMemorySearch) return { status: 500, body: { error: 'search_failed' } }
        const q = new URLSearchParams(search).get('q') || ''
        if (q === 'CSRF') {
          return {
            status: 200,
            body: {
              matches: [
                { name: 'csrf-guide', description: 'CSRF defense notes', type: 'reference', modified: '2026-11-21T10:00:00.000Z', size: 25 },
                ...extraMatches,
              ],
            },
          }
        }
        return { status: 200, body: { matches: [] } }
      }
      return null
    },
  })

  try {
    await b.mountPage()
    const memTab = b.container.querySelector('#pj-drawer-tab-memory')
    assert.ok(memTab)
    await act(async () => { memTab.click() })

    const searchInput = b.container.querySelector('input[type="search"]')
    assert.ok(searchInput)

    // Case a) Type CSRF and fire 3 identical-memory SSE updates during the 160ms debounce window
    await act(async () => {
      setControlValue(b.dom, searchInput, 'CSRF')
      b.eventSources[0].emit('open', {})
    })
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 45))
        b.eventSources[0].emit('update', { type: 'task:updated', projectId: 'p-11111111', ts: Date.now() + i })
      })
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 240)) })

    const csrfCalls = () => b.apiCalls.filter((c) => c.method === 'GET' && c.pathname === '/projects/p-11111111/memory' && c.search === '?q=CSRF')
    assert.equal(csrfCalls().length, 1, 'identical SSE refreshes must not reset debounce or double-fetch')
    assert.ok(b.container.querySelector('[data-memory-topic="csrf-guide"]'))

    // Case b) Real memory content addition via SSE triggers exactly 1 new search and renders new item
    extraMatches = [{ name: 'csrf-extra', description: 'CSRF token rotation', type: 'reference', modified: '2026-11-27T00:00:00.000Z', size: 18 }]
    await globalThis.fetch('/projects-api/projects/p-11111111/memory', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'csrf-extra',
        description: 'CSRF token rotation',
        type: 'reference',
        text: 'Rotate CSRF token.',
      }),
    })
    await act(async () => {
      b.eventSources[0].emit('update', { type: 'memory:updated', projectId: 'p-11111111', ts: Date.now() + 99 })
      await new Promise((r) => setTimeout(r, 150))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260))
    })
    assert.equal(csrfCalls().length, 2, 'real memory change must re-run search once')
    assert.ok(b.container.querySelector('[data-memory-topic="csrf-extra"]'))

    // Case c) Search endpoint 500 falls back to latest memory content added via SSE
    failMemorySearch = true
    await globalThis.fetch('/projects-api/projects/p-11111111/memory', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'offline-notes',
        description: 'offline fallback entry',
        type: 'reference',
        text: 'Offline fallback.',
      }),
    })
    await act(async () => {
      b.eventSources[0].emit('update', { type: 'memory:updated', projectId: 'p-11111111', ts: Date.now() + 199 })
      await new Promise((r) => setTimeout(r, 150))
    })
    await act(async () => {
      setControlValue(b.dom, searchInput, 'offline')
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260))
    })
    assert.ok(b.container.querySelector('[data-memory-topic="offline-notes"]'))
  } finally {
    await b.cleanup()
  }
})

test('missing workspace open-path shows localized error toast with settings recovery action and omits cloudy 12px inner glow', async () => {
  let openMode = 'missing'
  const b = makeBench({
    onApi({ method, pathname }) {
      if (method === 'POST' && pathname === '/open-path') {
        if (openMode === 'missing') return { status: 404, body: { error: 'path_not_found' } }
        if (openMode === 'missing_project') return { status: 404, body: { error: 'project_not_found' } }
        if (openMode === 'descriptive') return { status: 404, body: { error: '找不到参考文件：docs/spec.md', code: 'reference_not_found' } }
        return { status: 403, body: { error: 'path_outside_project_scope' } }
      }
      return null
    },
  })
  try {
    await b.mountPage()

    const injectedCss = [...b.dom.window.document.querySelectorAll('style')].map((el) => el.textContent).join('\n')
    assert.doesNotMatch(injectedCss, /inset 0 0 12px/, 'project cards and fallback controls must not apply cloudy 12px inner glow')

    const wsPill = b.container.querySelector('button.pj-ws-pill')
    assert.ok(wsPill)
    await act(async () => {
      wsPill.click()
      await new Promise((r) => setTimeout(r, 20))
    })

    const toast = b.container.querySelector('[data-toast]')
    assert.ok(toast, 'expected error toast on missing workspace')
    assert.equal(toast.getAttribute('data-tone'), 'error')
    assert.match(toast.textContent, /工作目录不存在或已被移动/)
    assert.match(toast.textContent, /\/repo\/alpha/)
    assert.doesNotMatch(toast.textContent, /path_not_found/)

    const recoverBtn = [...toast.querySelectorAll('button')].find((el) => el.textContent === '重新选择目录')
    assert.ok(recoverBtn, 'missing workspace toast must provide a reselect workspace action')
    await act(async () => { recoverBtn.click() })
    assert.ok(b.container.querySelector('[role="dialog"][aria-label="项目设置"]'), 'recovery action must open project settings modal')

    const closeSettingsBtn = b.container.querySelector('[role="dialog"][aria-label="项目设置"] button[aria-label="关闭"]')
    if (closeSettingsBtn) await act(async () => { closeSettingsBtn.click() })

    openMode = 'outside'
    await act(async () => {
      wsPill.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const scopeToast = b.container.querySelector('[data-toast]')
    assert.ok(scopeToast)
    assert.match(scopeToast.textContent, /不在当前项目允许访问的目录范围内/)
    assert.doesNotMatch(scopeToast.textContent, /path_outside_project_scope/)

    openMode = 'missing_project'
    await act(async () => {
      wsPill.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const missingProjToast = b.container.querySelector('[data-toast]')
    assert.ok(missingProjToast)
    assert.match(missingProjToast.textContent, /该项目已不存在或已被删除/)
    assert.doesNotMatch(missingProjToast.textContent, /工作目录不存在/)

    openMode = 'descriptive'
    await act(async () => {
      wsPill.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const descriptiveToast = b.container.querySelector('[data-toast]')
    assert.ok(descriptiveToast)
    assert.match(descriptiveToast.textContent, /找不到参考文件：docs\/spec\.md/)
  } finally {
    await b.cleanup()
  }
})

test('settings modal uses forwardRef SettingsSelect, inline header close, SettingsDirtyBar close guard, and zero backdrop-filter across all skins', async () => {
  const selectCalls = []
  const MockSettingsSelect = React.forwardRef(function MockSettingsSelect({ 'aria-label': ariaLabel, value, options, onChange }, ref) {
    selectCalls.push(ariaLabel)
    return h(
      'button',
      {
        ref,
        type: 'button',
        'data-settings-select': ariaLabel,
        'aria-haspopup': 'menu',
        onClick: () => {
          const next = (options || []).find((o) => o.id && o.id !== value)
          if (next) onChange(next.id)
        },
      },
      value || '',
    )
  })
  const MockDirtyBar = ({ dirty, message, discardLabel, saveLabel, onDiscard, onSave, busy, saveDisabled }) =>
    !dirty
      ? null
      : h(
          'div',
          { 'data-settings-dirty-bar': 'true' },
          h('span', null, message),
          onDiscard && h('button', { type: 'button', disabled: busy, onClick: onDiscard }, discardLabel),
          h('button', { type: 'button', disabled: busy || saveDisabled, onClick: onSave }, saveLabel),
        )

  const b = makeBench({
    modelsCatalog: {
      models: [
        {
          id: 'deepseek/deepseek-reasoner',
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          label: 'DeepSeek Reasoner',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        },
      ],
      enumerable: true,
      presets: [{ id: 'architect', label: '架构师' }],
      presetsEnumerable: true,
    },
    primitivesOverrides: {
      SettingsSelect: MockSettingsSelect,
      SettingsDirtyBar: MockDirtyBar,
    },
  })

  try {
    await b.mountPage()
    const injectedCss = [...b.dom.window.document.querySelectorAll('style')].map((el) => el.textContent).join('\n')
    assert.doesNotMatch(injectedCss, /backdrop-filter/i, 'dsh-project surfaces must not declare backdrop-filter on any skin')
    assert.match(injectedCss, /\.pj-empty-desc\{[^}]*max-width:340px[^}]*text-wrap:balance/, 'empty-state description must bound width and balance line wrapping to prevent orphan words')
    assert.match(injectedCss, /html\[data-desktop-tabs='true'\] \.pj-topbar[^{]*\{[^}]*height:44px/, 'desktopTabs topbar must align cleanly to 44px')
    // Every :hover rule injected by dsh-project must be gated inside @media (hover: hover).
    const strippedHoverBlocks = injectedCss.replace(/@media\s*\(hover:\s*hover\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, '')
    assert.doesNotMatch(strippedHoverBlocks, /:hover\b/, 'all dsh-project :hover selectors must be wrapped in @media (hover: hover)')

    await act(async () => { b.container.querySelector('button[aria-label="项目设置"]').click() })
    const head = b.container.querySelector('.pj-settings-head')
    assert.ok(head.querySelector('.pj-settings-title'))
    assert.ok(head.querySelector('button[aria-label="关闭"]'))

    assert.equal(b.container.querySelectorAll('select.pj-select').length, 0, 'must not fall back to native <select> when forwardRef SettingsSelect exists')
    assert.ok(b.container.querySelector('[data-settings-select="默认模型"]'))
    assert.ok(b.container.querySelector('[data-settings-select="思考强度"]'))
    assert.ok(b.container.querySelector('[data-settings-select="默认预设"]'))

    const nameInput = b.container.querySelector('.pj-settings-body input[aria-label="项目名称"]')
    await act(async () => { setControlValue(b.dom, nameInput, 'Alpha Renamed') })
    const dirtyBar = b.container.querySelector('[data-settings-dirty-bar="true"]')
    assert.ok(dirtyBar)

    // Attempting to close while dirty opens discard confirm instead of silently discarding
    await act(async () => { head.querySelector('button[aria-label="关闭"]').click() })
    const confirmDlg = b.container.querySelector('[role="dialog"][aria-label="放弃未保存的设置更改？"]')
    assert.ok(confirmDlg)
    await act(async () => {
      [...confirmDlg.querySelectorAll('button')].find((el) => el.textContent === '继续编辑').click()
    })
    assert.ok(b.container.querySelector('[data-settings-dirty-bar="true"]'))

    // Save via SettingsDirtyBar clears dirty state
    await act(async () => {
      [...b.container.querySelectorAll('[data-settings-dirty-bar="true"] button')].find((el) => el.textContent === '保存更改').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.ok(b.apiCalls.some((c) => c.method === 'PATCH' && c.body?.name === 'Alpha Renamed'))
    assert.equal(b.container.querySelector('[data-settings-dirty-bar="true"]'), null)
  } finally {
    await b.cleanup()
  }
})

test('initial project load failure shows persistent error state instead of onboarding hero and recovers on Retry', async () => {
  let shouldFail = true
  let releasePending = null
  let holdPending = true
  const b = makeBench({
    onApi: async ({ method, pathname }) => {
      if (method === 'GET' && pathname === '/projects') {
        if (holdPending) {
          await new Promise((resolve) => { releasePending = resolve })
        }
        if (shouldFail) {
          return { status: 503, body: { error: 'backend_down' } }
        }
      }
      return null
    },
  })
  try {
    // Mount while /projects fetch is pending -> shows loading state, never empty hero
    await b.mountPage()
    assert.ok(b.container.querySelector('[data-projects-loading="true"]'), 'must show loading state while initial fetch is pending')
    assert.equal(b.container.querySelector('[data-projects-empty="true"]'), null, 'must not show onboarding hero while loading')

    // Release pending request with 503 failure -> shows persistent error panel, never onboarding hero
    holdPending = false
    await act(async () => {
      releasePending()
      await new Promise((r) => setTimeout(r, 30))
    })

    const errPanel = b.container.querySelector('[data-projects-error="true"]')
    assert.ok(errPanel, 'must render persistent error panel on initial load failure')
    assert.equal(b.container.querySelector('[data-projects-empty="true"]'), null, 'must not render onboarding hero on error')
    assert.match(errPanel.textContent, /无法加载项目列表/)

    // Clicking Retry after backend recovers transitions into workspace
    shouldFail = false
    const retryBtn = [...errPanel.querySelectorAll('button')].find((el) => el.textContent.includes('重试'))
    assert.ok(retryBtn, 'error panel must provide a Retry button')
    await act(async () => {
      retryBtn.click()
      await new Promise((r) => setTimeout(r, 40))
    })
    assert.equal(b.container.querySelector('[data-projects-error="true"]'), null)
    assert.ok(b.container.querySelector('[data-projects-topbar="true"]'), 'must open workspace after Retry succeeds')
  } finally {
    await b.cleanup()
  }

  // Also verify Retry -> empty onboarding view when backend returns 0 projects
  let failEmpty = true
  const bEmpty = makeBench({
    projects: [],
    onApi: ({ method, pathname }) => {
      if (method === 'GET' && pathname === '/projects' && failEmpty) {
        return { status: 500, body: { error: 'upstream_timeout' } }
      }
      return null
    },
  })
  try {
    await bEmpty.mountPage()
    assert.ok(bEmpty.container.querySelector('[data-projects-error="true"]'))
    assert.equal(bEmpty.container.querySelector('[data-projects-empty="true"]'), null)

    failEmpty = false
    const retryBtn = [...bEmpty.container.querySelectorAll('[data-projects-error="true"] button')].find((el) => el.textContent.includes('重试'))
    assert.ok(retryBtn)
    await act(async () => {
      retryBtn.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(bEmpty.container.querySelector('[data-projects-error="true"]'), null)
    assert.ok(bEmpty.container.querySelector('[data-projects-empty="true"]'), 'must render onboarding hero once loadState is ready with 0 projects')
  } finally {
    await bEmpty.cleanup()
  }
})

test('SSE disconnected and unavailable states display degraded status banner with manual refresh and clear on reconnect', async () => {
  const b = makeBench()
  try {
    await b.mountPage()
    assert.equal(b.container.querySelector('[data-projects-sse-status]'), null, 'no SSE warning while connecting/connected')

    // Emit SSE error -> disconnected indicator with manual Refresh button
    await act(async () => { b.eventSources[0].fail() })
    const banner = b.container.querySelector('[data-projects-sse-status="disconnected"]')
    assert.ok(banner, 'must display disconnected SSE indicator')
    const refreshBtn = [...banner.querySelectorAll('button')].find((el) => el.textContent.includes('手动刷新'))
    assert.ok(refreshBtn, 'SSE indicator must include a manual Refresh button')

    // Clicking manual Refresh issues a fresh GET /projects request
    const beforeCount = b.apiCalls.filter((c) => c.method === 'GET' && c.pathname === '/projects').length
    await act(async () => {
      refreshBtn.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    const afterCount = b.apiCalls.filter((c) => c.method === 'GET' && c.pathname === '/projects').length
    assert.ok(afterCount > beforeCount, 'manual Refresh button must trigger refresh')

    // Wait for reconnect and emit open -> banner clears automatically
    await act(async () => { await new Promise((r) => setTimeout(r, 1100)) })
    assert.equal(b.eventSources.length, 2)
    await act(async () => {
      b.eventSources[1].emit('open', {})
      await new Promise((r) => setTimeout(r, 120))
    })
    assert.equal(b.container.querySelector('[data-projects-sse-status]'), null, 'SSE warning must clear after reconnect succeeds')
  } finally {
    await b.cleanup()
  }

  // Unavailable EventSource -> shows unavailable status banner immediately
  const bNoSse = makeBench({ disableEventSource: true })
  try {
    await bNoSse.mountPage()
    const unavailableBanner = bNoSse.container.querySelector('[data-projects-sse-status="unavailable"]')
    assert.ok(unavailableBanner, 'must display unavailable SSE indicator when EventSource is absent')
    assert.ok([...unavailableBanner.querySelectorAll('button')].some((el) => el.textContent.includes('手动刷新')))
  } finally {
    await bNoSse.cleanup()
  }
})

test('background scheduleRefresh failure preserves loaded data, shows stale-data banner with Retry, and clears on recovery', async () => {
  let failList = false
  let failDetail = false
  const b = makeBench({
    onApi: ({ method, pathname }) => {
      if (method === 'GET' && pathname === '/projects' && failList) {
        return { status: 500, body: { error: 'list_refresh_failed' } }
      }
      if (method === 'GET' && pathname === '/projects/p-11111111' && failDetail) {
        return { status: 500, body: { error: 'detail_refresh_failed' } }
      }
      return null
    },
  })
  try {
    await b.mountPage()
    assert.ok(b.container.querySelector('[data-projects-topbar="true"]'))
    assert.match(b.container.textContent, /Alpha Project/)

    // 1) Background loadProjects failure inside scheduleRefresh
    failList = true
    await act(async () => {
      b.eventSources[0].emit('open', {})
      b.eventSources[0].emit('update', { type: 'project:updated', projectId: 'p-11111111', ts: Date.now() })
      await new Promise((r) => setTimeout(r, 140))
    })
    const staleBanner1 = b.container.querySelector('[data-projects-refresh-error="true"]')
    assert.ok(staleBanner1, 'must show stale-data banner when background loadProjects fails')
    assert.match(b.container.textContent, /Alpha Project/, 'must preserve existing project data')

    // Recover by clicking Retry
    failList = false
    const retryBtn1 = [...staleBanner1.querySelectorAll('button')].find((el) => el.textContent.includes('重试'))
    assert.ok(retryBtn1)
    await act(async () => {
      retryBtn1.click()
      await new Promise((r) => setTimeout(r, 40))
    })
    assert.equal(b.container.querySelector('[data-projects-refresh-error="true"]'), null, 'stale-data banner must clear after successful retry')

    // 2) Background loadDetail failure inside scheduleRefresh
    failDetail = true
    await act(async () => {
      b.eventSources[0].emit('update', { type: 'task:updated', projectId: 'p-11111111', ts: Date.now() })
      await new Promise((r) => setTimeout(r, 140))
    })
    const staleBanner2 = b.container.querySelector('[data-projects-refresh-error="true"]')
    assert.ok(staleBanner2, 'must show stale-data banner when background loadDetail fails')
    assert.match(b.container.textContent, /Implement SSE backend/, 'must preserve existing task detail data')

    // Recover on next successful SSE refresh
    failDetail = false
    await act(async () => {
      b.eventSources[0].emit('update', { type: 'task:updated', projectId: 'p-11111111', ts: Date.now() })
      await new Promise((r) => setTimeout(r, 140))
    })
    assert.equal(b.container.querySelector('[data-projects-refresh-error="true"]'), null, 'stale-data banner must auto-clear on next successful refresh')
  } finally {
    await b.cleanup()
  }
})

test('drawer resize injects PAGE_CSS once in document.head with zero style mutations during drag and rAF-throttles pointermove', async () => {
  const b = makeBench({ containerWidth: 1200 })
  try {
    const rafQueue = []
    b.dom.window.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    b.dom.window.cancelAnimationFrame = () => {}

    await b.mountPage()
    const headStyle = b.dom.window.document.head.querySelector('style#dsh-project-page-css')
    assert.ok(headStyle, 'PAGE_CSS must be injected once into document.head')
    assert.equal(b.container.querySelectorAll('style').length, 0, 'ProjectsPage must not render inline <style> inside container')

    let styleMutations = 0
    const origInnerHtml = Object.getOwnPropertyDescriptor(b.dom.window.Element.prototype, 'innerHTML')
    const origTextContent = Object.getOwnPropertyDescriptor(b.dom.window.Node.prototype, 'textContent')
    Object.defineProperty(headStyle, 'innerHTML', {
      configurable: true,
      get() { return origInnerHtml.get.call(this) },
      set(v) { styleMutations += 1; origInnerHtml.set.call(this, v) },
    })
    Object.defineProperty(headStyle, 'textContent', {
      configurable: true,
      get() { return origTextContent.get.call(this) },
      set(v) { styleMutations += 1; origTextContent.set.call(this, v) },
    })

    const sep = b.container.querySelector('[role="separator"]')
    assert.ok(sep)

    // Drag left by 60px across multiple pointermove events in the same frame
    await act(async () => {
      const down = new b.dom.window.MouseEvent('pointerdown', { clientX: 800, button: 0, bubbles: true })
      sep.dispatchEvent(down)
      b.dom.window.dispatchEvent(new b.dom.window.MouseEvent('pointermove', { clientX: 780, bubbles: true }))
      b.dom.window.dispatchEvent(new b.dom.window.MouseEvent('pointermove', { clientX: 760, bubbles: true }))
      b.dom.window.dispatchEvent(new b.dom.window.MouseEvent('pointermove', { clientX: 740, bubbles: true }))
    })
    assert.equal(rafQueue.length, 1, 'multiple pointermove events in one frame must coalesce into a single rAF callback')

    await act(async () => {
      const cb = rafQueue.shift()
      cb(16)
    })
    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.MouseEvent('pointerup', { clientX: 740, bubbles: true }))
    })

    assert.equal(styleMutations, 0, 'resizing drawer must not write innerHTML or textContent to PAGE_CSS <style>')
    assert.equal(b.dom.window.document.head.querySelectorAll('style#dsh-project-page-css').length, 1, 'must not recreate PAGE_CSS <style> node')
    assert.equal(b.dom.window.document.head.querySelector('style#dsh-project-page-css'), headStyle, 'must preserve exact <style> node identity')
    assert.equal(Number(b.storage.get('projects.execWidth')), 400, 'final resized width must be persisted')

    // Unmount via cleanup removes ref-counted <style> node from document.head
    await b.cleanup()
    assert.equal(headStyle.parentNode, null, 'ref-counted PAGE_CSS <style> must be removed on unmount')
    return
  } finally {
    if (b.dom.window.document) await b.cleanup()
  }
})

test('typing into TaskDiffPanel feedback input does not re-split diffText or re-render memoized diff block', async () => {
  const diffPayload = '@@ -1,3 +1,5 @@\n-old line\n+new line\n context line'
  const b = makeBench({
    diffStore: {
      't-run11111': {
        available: true,
        branch: 'project/t-run11111',
        worktreePath: '/tmp/wt/t-run11111',
        baseRef: 'main',
        files: [{ path: 'lib/http.js', status: 'modified', additions: 1, deletions: 1 }],
        diff: diffPayload,
        truncated: false,
      },
    },
  })
  const origSplit = String.prototype.split
  try {
    await b.mountPage()
    // Open task detail and switch to Diff tab
    const taskCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Implement SSE backend'))
    assert.ok(taskCard)
    await act(async () => {
      taskCard.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    const diffTab = [...b.container.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('改动'))
    assert.ok(diffTab)
    await act(async () => {
      diffTab.click()
      await new Promise((r) => setTimeout(r, 30))
    })

    const pre = b.container.querySelector('pre.pj-diff-pre[data-diff-code-block="true"]')
    assert.ok(pre, 'memoized diff code block must render')
    const initialSpans = [...pre.querySelectorAll('span.pj-diff-line')]
    assert.equal(initialSpans.length, 4)

    let diffSplitCalls = 0
    String.prototype.split = function patchedSplit(sep, limit) {
      if (String(this) === diffPayload && sep === '\n') diffSplitCalls += 1
      return origSplit.call(this, sep, limit)
    }

    const feedbackInput = b.container.querySelector('input[aria-label="向此执行者发修改意见"]')
    assert.ok(feedbackInput)
    await act(async () => { setControlValue(b.dom, feedbackInput, 'Please rename helper') })
    await act(async () => { setControlValue(b.dom, feedbackInput, 'Please rename helper and add test') })

    assert.equal(diffSplitCalls, 0, 'typing in feedback input must not re-run diffText.split("\\n")')
    const afterPre = b.container.querySelector('pre.pj-diff-pre[data-diff-code-block="true"]')
    assert.equal(afterPre, pre, 'diff <pre> element must not be recreated while typing')
    const afterSpans = [...afterPre.querySelectorAll('span.pj-diff-line')]
    assert.equal(afterSpans.length, initialSpans.length)
    for (let i = 0; i < initialSpans.length; i += 1) {
      assert.equal(afterSpans[i], initialSpans[i], `diff line span ${i} must keep identical DOM node while typing`)
    }
  } finally {
    String.prototype.split = origSplit
    await b.cleanup()
  }
})

test('ProjectsOverview cards use article + native sibling buttons with zero nested interactive roles', async () => {
  const b = makeBench({ coordinatorSessionId: 'sess-coord-main' })
  try {
    await b.mountPage()
    // Navigate back to ProjectsOverview
    const allBtn = b.container.querySelector('button[aria-label="全部项目"]')
    assert.ok(allBtn)
    await act(async () => { allBtn.click() })

    const cards = [...b.container.querySelectorAll('.pj-card')]
    assert.equal(cards.length, 1)
    const card = cards[0]
    assert.equal(card.tagName, 'ARTICLE', 'project card must be a semantic <article>')
    assert.equal(card.getAttribute('role'), null, 'project card must not carry role="button"')
    assert.equal(card.getAttribute('tabindex'), null, 'project card must not be a focusable container')
    assert.equal(card.querySelector('[role="button"] button'), null, 'must never nest buttons inside role="button"')

    const openBtn = card.querySelector('h2.pj-card-name > button.pj-card-open-btn[type="button"]')
    assert.ok(openBtn, 'project title must render a native button inside h2')
    assert.equal(openBtn.textContent, 'Alpha Project')

    // Action buttons are independent siblings; Enter/Space on Settings/Archive/Delete does NOT open the project
    const settingsBtn = card.querySelector('button[aria-label="项目设置: Alpha Project"]')
    const archiveBtn = card.querySelector('button[aria-label="归档项目: Alpha Project"]')
    const deleteBtn = card.querySelector('button[aria-label="删除项目: Alpha Project"]')
    assert.ok(settingsBtn && archiveBtn && deleteBtn)
    assert.equal(openBtn.contains(settingsBtn), false)
    assert.equal(openBtn.contains(archiveBtn), false)
    assert.equal(openBtn.contains(deleteBtn), false)

    // Keydown Enter/Space on Delete button does not bubble into a card-open handler
    await act(async () => {
      deleteBtn.focus()
      deleteBtn.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      deleteBtn.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    })
    assert.ok(b.container.querySelector('[data-projects-overview="true"]'), 'keydown on card action button must not navigate into workspace')

    // Clicking Delete opens DeleteProjectModal while staying on overview
    await act(async () => { deleteBtn.click() })
    assert.ok(b.container.querySelector('[role="dialog"][aria-label*="Alpha Project"]'))
    assert.ok(b.container.querySelector('[data-projects-overview="true"]'))
    const closeDel = b.container.querySelector('[role="dialog"] button[aria-label="关闭"]')
    await act(async () => { closeDel.click() })

    // Clicking native title button opens the project workspace
    await act(async () => { openBtn.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    assert.equal(b.container.querySelector('[data-projects-overview="true"]'), null)
    assert.ok(b.container.querySelector('[data-projects-topbar="true"]'))

    // Return to overview and verify clicking the <article class="pj-card"> surface also opens the workspace
    const allBtnAgain = b.container.querySelector('button[aria-label="全部项目"]')
    assert.ok(allBtnAgain)
    await act(async () => { allBtnAgain.click() })
    const cardAgain = b.container.querySelector('.pj-card')
    assert.ok(cardAgain)
    await act(async () => { cardAgain.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    assert.equal(b.container.querySelector('[data-projects-overview="true"]'), null)
    assert.ok(b.container.querySelector('[data-projects-topbar="true"]'))
  } finally {
    await b.cleanup()
  }
})

test('task menu keyboard triggers (button, Shift+F10, ContextMenu), menu arrow/Escape focus return, Primitives.Menu delegation, and TaskDetailStage Delete button', async () => {
  const b = makeBench({ coordinatorSessionId: 'sess-coord-main' })
  try {
    await b.mountPage()

    // Every task card has a visible keyboard-focusable sibling menu button with aria-haspopup="menu"
    const taskCards = [...b.container.querySelectorAll('.pj-task-card')]
    const actionBtns = [...b.container.querySelectorAll('button.pj-task-actions-btn')]
    assert.equal(actionBtns.length, taskCards.length)
    assert.ok(actionBtns.length >= 4)

    const queuedCard = taskCards.find((el) => el.textContent.includes('Write docs'))
    const queuedActionBtn = b.container.querySelector('button[aria-label="任务操作: Write docs"]')
    assert.ok(queuedCard && queuedActionBtn)
    assert.equal(queuedActionBtn.getAttribute('aria-haspopup'), 'menu')
    assert.equal(queuedActionBtn.getAttribute('aria-expanded'), 'false')

    // Open via sibling actions button -> focuses first menuitem, arrows navigate, Escape closes & restores focus
    await act(async () => {
      queuedActionBtn.focus()
      queuedActionBtn.click()
    })
    assert.equal(queuedActionBtn.getAttribute('aria-expanded'), 'true')
    const menuEl = b.container.querySelector('[role="menu"][aria-label="任务操作"]')
    assert.ok(menuEl)
    const items = [...menuEl.querySelectorAll('button[role="menuitem"]')]
    assert.ok(items.length >= 2)
    assert.equal(b.dom.window.document.activeElement, items[0], 'opening menu must focus first menuitem')

    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    assert.equal(b.dom.window.document.activeElement, items[1])

    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    assert.equal(b.dom.window.document.activeElement, items[0])

    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    assert.equal(b.dom.window.document.activeElement, items[items.length - 1])

    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    assert.equal(b.dom.window.document.activeElement, items[items.length - 2])

    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(b.container.querySelector('[role="menu"][aria-label="任务操作"]'), null)
    assert.equal(queuedActionBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(b.dom.window.document.activeElement, queuedActionBtn, 'Escape must restore focus to menu trigger')

    // Shift+F10 on task card opens menu and Escape restores focus to the card
    await act(async () => {
      queuedCard.focus()
      queuedCard.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }))
    })
    assert.ok(b.container.querySelector('[role="menu"][aria-label="任务操作"]'))
    await act(async () => {
      b.dom.window.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(b.dom.window.document.activeElement, queuedCard)

    // ContextMenu key on task card opens menu -> Delete opens untimed modal without archive switch (no childSessionId) -> confirm delete-only
    await act(async () => {
      queuedCard.focus()
      queuedCard.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }))
    })
    const delQueuedItem = [...b.container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('删除'))
    assert.ok(delQueuedItem)
    await act(async () => { delQueuedItem.click() })
    const delQueuedDlg = b.container.querySelector('[role="dialog"][aria-label*="Write docs"]')
    assert.ok(delQueuedDlg)
    assert.equal(delQueuedDlg.querySelector('[role="switch"]'), null, 'task without childSessionId must not show archive switch')
    const confirmOnlyBtn = [...delQueuedDlg.querySelectorAll('button')].find((el) => el.textContent === '只删任务')
    assert.ok(confirmOnlyBtn)
    await act(async () => { confirmOnlyBtn.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'DELETE' && c.pathname === '/projects/p-11111111/tasks/t-que44444' && c.search === ''))

    // TaskDetailStage exposes a Delete button in .pj-detail-controls
    const reviewCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Audit diff endpoint'))
    assert.ok(reviewCard)
    await act(async () => { reviewCard.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    const detailDeleteBtn = [...b.container.querySelectorAll('.pj-detail-controls button')].find((el) => el.textContent.includes('删除'))
    assert.ok(detailDeleteBtn, 'TaskDetailStage .pj-detail-controls must expose a Delete button')
    await act(async () => { detailDeleteBtn.click() })
    const detailDelDlg = b.container.querySelector('[role="dialog"][aria-label*="Audit diff endpoint"]')
    assert.ok(detailDelDlg, 'TaskDetailStage Delete button must open untimed DeleteTaskModal')
    const confirmDetailOnly = [...detailDelDlg.querySelectorAll('button')].find((el) => el.textContent === '只删任务')
    await act(async () => { confirmDetailOnly.click() })
    assert.ok(b.apiCalls.some((c) => c.method === 'DELETE' && c.pathname === '/projects/p-11111111/tasks/t-rev22222' && c.search === ''))
  } finally {
    await b.cleanup()
  }
})

test('TaskContextMenu delegates to Primitives.Menu when provided', async () => {
  const menuPropsLog = []
  const MockMenu = (props) => {
    if (props.contextual) menuPropsLog.push(props)
    return h(
      'span',
      null,
      props.anchor,
      props.open &&
        h(
          'div',
          { role: 'menu', 'data-primitive-menu': 'true' },
          (props.items || []).map((item) =>
            item.type === 'separator'
              ? h('div', { key: item.id, role: 'separator' })
              : h('button', { key: item.id, type: 'button', role: 'menuitem', onClick: () => props.onSelect && props.onSelect(item.id) }, item.label),
          ),
        ),
    )
  }
  const b = makeBench({ coordinatorSessionId: 'sess-coord-main', primitivesOverrides: { Menu: MockMenu } })
  try {
    await b.mountPage()
    const actionBtn = b.container.querySelector('button[aria-label="任务操作: Audit diff endpoint"]')
    assert.ok(actionBtn)
    await act(async () => { actionBtn.click() })
    const last = menuPropsLog[menuPropsLog.length - 1]
    assert.ok(last, 'TaskContextMenu must render Primitives.Menu when available')
    assert.equal(last.open, true)
    assert.equal(last.contextual, true)
    assert.equal(last.autoFocus, true)
    assert.equal(last.portal, true)
    assert.equal(typeof last.returnFocus, 'function')
    assert.equal(last.returnFocus(), actionBtn)
    assert.equal(last.anchorRef?.current, actionBtn)
    assert.equal(last.anchorPoint, undefined)

    // Right-click passes anchorPoint instead of anchorRef
    const runCard = [...b.container.querySelectorAll('.pj-task-card')].find((el) => el.textContent.includes('Implement SSE backend'))
    await act(async () => {
      runCard.dispatchEvent(new b.dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 145, clientY: 210 }))
    })
    const pointCall = menuPropsLog[menuPropsLog.length - 1]
    assert.deepEqual(plain(pointCall.anchorPoint), { x: 145, y: 210 })
    assert.equal(pointCall.anchorRef, undefined)
    assert.equal(pointCall.returnFocus(), runCard)
  } finally {
    await b.cleanup()
  }
})

test('OverlayDrawerHost delegates to Primitives.useModalLayer when provided', async () => {
  const modalLayerCalls = []
  const b = makeBench({
    containerWidth: 600,
    coordinatorSessionId: 'sess-coord-main',
    primitivesOverrides: {
      useModalLayer: (ref, open, onClose) => {
        modalLayerCalls.push({ ref, open, onClose })
      },
    },
  })
  try {
    await b.mountPage()
    const toggleBtn = b.container.querySelector('button.pj-tasks-toggle')
    assert.ok(toggleBtn)
    await act(async () => { toggleBtn.click() })
    const openCall = [...modalLayerCalls].reverse().find((c) => c.open === true)
    assert.ok(openCall, 'OverlayDrawerHost must call Primitives.useModalLayer with open=true')
    assert.equal(openCall.ref?.current?.getAttribute('role'), 'dialog')
    assert.equal(typeof openCall.onClose, 'function')
    await act(async () => { openCall.onClose() })
    assert.equal(b.container.querySelector('.pj-overlay-panel[role="dialog"]'), null)
  } finally {
    await b.cleanup()
  }
})

test('OverlayDrawerHost uses dialog semantics, background inert, Tab focus trap, nested Escape ordering, and focus restoration', async () => {
  const b = makeBench({ containerWidth: 600, coordinatorSessionId: 'sess-coord-main' })
  try {
    await b.mountPage()
    const toggleBtn = b.container.querySelector('button.pj-tasks-toggle')
    const topbar = b.container.querySelector('[data-projects-topbar="true"]')
    const stage = b.container.querySelector('section.pj-stage')
    assert.ok(toggleBtn && topbar && stage)
    assert.equal(topbar.hasAttribute('inert'), false)
    assert.equal(stage.hasAttribute('inert'), false)

    // Open overlay drawer from toggle button
    await act(async () => {
      toggleBtn.focus()
      toggleBtn.click()
    })

    const dialog = b.container.querySelector('.pj-overlay-panel[role="dialog"]')
    assert.ok(dialog, 'OverlayDrawerHost must render a role="dialog" panel')
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    assert.equal(dialog.getAttribute('aria-label'), '项目上下文')
    assert.equal(dialog.getAttribute('tabindex'), '-1')
    assert.equal(topbar.hasAttribute('inert'), true, 'topbar must be inert while overlay drawer is open')
    assert.equal(stage.hasAttribute('inert'), true, '.pj-stage must be inert while overlay drawer is open')
    assert.ok(dialog.contains(b.dom.window.document.activeElement), 'opening overlay drawer must move focus inside dialog')

    // Tab and Shift+Tab wrap inside the modal drawer
    const focusables = [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex="0"]')]
    assert.ok(focusables.length >= 2)
    const firstStop = focusables[0]
    const lastStop = focusables[focusables.length - 1]
    await act(async () => {
      lastStop.focus()
      b.dom.window.document.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    assert.equal(b.dom.window.document.activeElement, firstStop, 'Tab from last stop must wrap to first stop')

    await act(async () => {
      firstStop.focus()
      b.dom.window.document.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(b.dom.window.document.activeElement, lastStop, 'Shift+Tab from first stop must wrap to last stop')

    // Open foreground TaskContextMenu inside the overlay drawer: first Escape closes menu ONLY, second Escape closes drawer & restores focus to toggleBtn
    const actionBtn = dialog.querySelector('button.pj-task-actions-btn')
    assert.ok(actionBtn)
    await act(async () => {
      actionBtn.focus()
      actionBtn.click()
    })
    assert.ok(b.container.querySelector('[role="menu"][aria-label="任务操作"]'))

    await act(async () => {
      b.dom.window.document.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(b.container.querySelector('[role="menu"][aria-label="任务操作"]'), null, 'first Escape must close foreground menu')
    assert.ok(b.container.querySelector('.pj-overlay-panel[role="dialog"]'), 'first Escape must keep overlay drawer open')
    assert.equal(b.dom.window.document.activeElement, actionBtn)

    await act(async () => {
      b.dom.window.document.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(b.container.querySelector('.pj-overlay-panel[role="dialog"]'), null, 'second Escape must close overlay drawer')
    assert.equal(topbar.hasAttribute('inert'), false, 'closing drawer must clear topbar inert')
    assert.equal(stage.hasAttribute('inert'), false, 'closing drawer must clear .pj-stage inert')
    assert.equal(b.dom.window.document.activeElement, toggleBtn, 'closing drawer must restore focus to toggle button')

    // Re-open and click mask to dismiss
    await act(async () => { toggleBtn.click() })
    const mask = b.container.querySelector('.pj-overlay-mask')
    assert.ok(mask)
    await act(async () => { mask.click() })
    assert.equal(b.container.querySelector('.pj-overlay-panel[role="dialog"]'), null, 'clicking mask must close overlay drawer')
  } finally {
    await b.cleanup()
  }
})

