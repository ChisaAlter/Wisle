/** Embedded renderer. Identity, persistence and session routing belong to the host. */
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { renderInline } from './inline.ts'
import { invokeGenuiAction, useGenuiAction, type GenuiActionAck, type GenuiActionHandler } from './action-context.ts'
import { GenuiComponentStateContext } from './component-state.tsx'
import { GenuiRenderBoundary, GenuiRenderDiagnosticsProvider } from './render-diagnostics.tsx'
import { CopyPreviewContext, useCopyPreviewState } from './copy-preview-state.ts'
import css from './GenuiBlock.module.css'
import { renderNode } from './blocks/render-node.tsx'
import type { AnswersState, GenuiBlockProps } from './blocks/state.ts'
import type { BlockInteractionState } from './interaction-state.ts'
import type { GenuiSpec } from './spec.ts'
import { compileSubmissionRegistry } from './submission-registry.ts'
import { evaluateComputed, resolveComputedSpec } from './computed.ts'
import { parseDecimalNumber } from './safe-math.ts'
import { walkGenuiNodes } from './walk-spec.ts'
import { repairMap } from './map-data.ts'
import { t, useLocaleRevision, useT } from './i18n/index.ts'

export const GENUI_ACTION_DEBOUNCE_MS = 300

const specFingerprintCache = new WeakMap<GenuiSpec, string>()

/** Cached structural fingerprint for a GenuiSpec reference. */
export function specFingerprint(spec: GenuiSpec): string {
  const cached = specFingerprintCache.get(spec)
  if (cached !== undefined) return cached
  const fingerprint = JSON.stringify(spec)
  specFingerprintCache.set(spec, fingerprint)
  return fingerprint
}

function useDebouncedAction(handler: GenuiActionHandler | undefined, sourceRevision: unknown, sourceId: string | undefined): GenuiActionHandler | undefined {
  const pending = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; resolve: (ack: GenuiActionAck) => void }>())
  const current = useRef(handler)
  useLayoutEffect(() => { current.current = handler }, [handler])
  useLayoutEffect(() => () => {
    for (const item of pending.current.values()) {
      clearTimeout(item.timer)
      item.resolve({ status: 'cancelled', message: 'The component source changed or unmounted before the action was sent.' })
    }
    pending.current.clear()
  }, [sourceRevision, sourceId])
  const dispatch = useCallback<GenuiActionHandler>((action, payload) => {
    const send = (): Promise<GenuiActionAck> => current.current === undefined
      ? Promise.resolve({ status: 'failed', message: t('action.unavailable') })
      : invokeGenuiAction(current.current, action, payload)
    if (payload.type !== 'slider') return send()
    const key: string = `${action}\0${typeof payload.id === 'string' ? payload.id : ''}`
    const previous = pending.current.get(key)
    if (previous !== undefined) {
      clearTimeout(previous.timer)
      previous.resolve({ status: 'cancelled', message: 'Superseded by a newer slider value.' })
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => { pending.current.delete(key); void send().then(resolve) }, GENUI_ACTION_DEBOUNCE_MS)
      pending.current.set(key, { timer, resolve })
    })
  }, [])
  return handler === undefined ? undefined : dispatch
}

/**
 * Structural spec equality for the memo comparator: the host re-parses the
 * document on streaming chunks and can produce a FRESH object even when the
 * repaired content is unchanged. The default shallow memo would re-render the
 * whole tree per chunk; a cached content fingerprint skips those renders.
 */
function specEquivalent(a: GenuiSpec, b: GenuiSpec): boolean {
  if (a === b) return true
  return specFingerprint(a) === specFingerprint(b)
}

function GenuiBlockInstance({ spec, diagnosticSourceId, animateEntrance = true, initialState, onStateChange, onStateSnapshot, onAction: suppliedAction }: GenuiBlockProps) {
  const t = useT()
  const localeRevision = useLocaleRevision()
  const contextAction = useGenuiAction()
  const hostAction = useDebouncedAction(suppliedAction ?? contextAction, spec, diagnosticSourceId)
  const [actionError, setActionError] = useState<string | null>(null)
  const alive = useRef(true)
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const onAction = useMemo<GenuiActionHandler | undefined>(() => hostAction === undefined ? undefined : async (action, payload) => {
    const ack = await hostAction(action, payload)
    if (alive.current) setActionError(ack.status === 'failed' ? ack.message : null)
    return ack
  }, [hostAction])
  const copyPreviews = useCopyPreviewState(spec)
  const fieldKinds = useMemo(() => {
    const numeric = new Set<string>()
    const secret = new Set<string>()
    const declared = new Set<string>()
    const mapOptions = new Map<string, Set<string>>()
    walkGenuiNodes(spec, node => {
      if ((node.type === 'input' || node.type === 'textarea' || node.type === 'select' || node.type === 'slider' || node.type === 'map') && node.id !== undefined) declared.add(node.id)
      if (node.type === 'map' && node.id !== undefined) {
        mapOptions.set(node.id, new Set(repairMap(node)?.locations.map(location => location.id)))
      }
      if (node.type !== 'input' || node.id === undefined) return
      if (node.inputType === 'number') numeric.add(node.id)
      if (node.inputType === 'password') secret.add(node.id)
    })
    return { numeric, secret, declared, mapOptions }
  }, [spec])
  const secretFields = fieldKinds.secret
  const sanitize = useCallback((candidate: BlockInteractionState): BlockInteractionState => ({
    ...candidate, fields: Object.fromEntries(Object.entries(candidate.fields ?? {}).filter(([id]) => !secretFields.has(id))),
  }), [secretFields])
  const [state, setState] = useState<BlockInteractionState>(() => sanitize(initialState ?? {}))
  const [prevInitialState, setPrevInitialState] = useState<BlockInteractionState | undefined>(initialState)
  // External snapshots can replace state at the same document identity.
  if (prevInitialState !== initialState) {
    setPrevInitialState(initialState)
    setState(sanitize(initialState ?? {}))
  }
  const stateRef = useRef(state)
  const callbacks = useRef({ onStateChange, onStateSnapshot, secretFields })
  useLayoutEffect(() => {
    stateRef.current = state
    callbacks.current = { onStateChange, onStateSnapshot, secretFields }
  }, [state, onStateChange, onStateSnapshot, secretFields])
  const commit = useCallback((update: (previous: BlockInteractionState) => BlockInteractionState): void => {
    const previous = stateRef.current
    const candidate = update(previous)
    if (candidate === previous) return
    const next = { ...candidate, fields: Object.fromEntries(Object.entries(candidate.fields ?? {}).filter(([id]) => !callbacks.current.secretFields.has(id))) }
    stateRef.current = next
    setState(next)
    // Synchronous notification makes immediate unmount/host navigation safe.
    callbacks.current.onStateChange?.(next)
    callbacks.current.onStateSnapshot?.(next)
  }, [])
  useLayoutEffect(() => { onStateSnapshot?.(sanitize(stateRef.current)) }, [onStateSnapshot, sanitize])
  // Drafts stay bound to declared spec fields: a spec replacement that drops a
  // field must not keep its draft in submissions or exports, and a map value
  // must point at a location that still exists.
  const fields = useMemo(() => Object.fromEntries(Object.entries(state.fields ?? {})
    .filter(([id]) => fieldKinds.declared.has(id) && !secretFields.has(id))
    .map(([id, value]) => [id, fieldKinds.mapOptions.get(id)?.has(value) === false ? '' : value])), [state.fields, fieldKinds, secretFields])
  const invalidNumericFields = useMemo(() => new Set(Object.entries(fields)
    .filter(([id, value]) => fieldKinds.numeric.has(id) && value.trim() !== '' && parseDecimalNumber(value) === undefined)
    .map(([id]) => id)), [fields, fieldKinds])
  // Computed fields read the last accepted value for numeric inputs: a
  // half-typed draft must not collapse a chart reference to an error.
  const [lastValidNumeric, setLastValidNumeric] = useState<Record<string, string>>({})
  useLayoutEffect(() => {
    setLastValidNumeric(previous => {
      const next: Record<string, string> = {}
      let changed = false
      for (const [id, value] of Object.entries(fields)) {
        if (!fieldKinds.numeric.has(id)) continue
        const resolved = value.trim() === '' || parseDecimalNumber(value) !== undefined
          ? value
          : previous[id]
        if (resolved !== undefined) {
          next[id] = resolved
          if (previous[id] !== resolved) changed = true
        }
      }
      if (!changed && Object.keys(previous).length === Object.keys(next).length) return previous
      return next
    })
  }, [fields, fieldKinds])
  const computedSpec = useMemo(() => {
    void localeRevision
    const numericValues: Record<string, string> = {}
    for (const [id, value] of Object.entries(fields)) {
      if (!fieldKinds.numeric.has(id)) continue
      if (value.trim() === '' || parseDecimalNumber(value) !== undefined) numericValues[id] = value
      else if (Object.hasOwn(lastValidNumeric, id)) numericValues[id] = lastValidNumeric[id]!
    }
    return resolveComputedSpec(spec, evaluateComputed(spec, { ...fields, ...numericValues }))
  }, [spec, fields, fieldKinds, lastValidNumeric, localeRevision])
  const submissionRegistry = useMemo(() => compileSubmissionRegistry(computedSpec), [computedSpec])
  // Answers survive in host state; a spec replacement can remove a group or
  // change its options, so reads filter through the live registry.
  const answers = useMemo(() => Object.fromEntries(Object.entries(state.answers ?? {}).filter(([group, choice]) => {
    const member = submissionRegistry.members.get(group)
    return member?.kind === 'radio' && member.options.includes(choice)
  })), [state.answers, submissionRegistry])
  const multiAnswers = useMemo(() => Object.fromEntries(Object.entries(state.multiAnswers ?? {}).flatMap(([group, choices]) => {
    const member = submissionRegistry.members.get(group)
    return member?.kind === 'checkbox' ? [[group, choices.filter(choice => member.choices.has(choice))]] : []
  })), [state.multiAnswers, submissionRegistry])
  const setAnswer = useCallback((group: string, choice: string) => commit(previous => previous.answers?.[group] === choice ? previous : { ...previous, answers: { ...previous.answers, [group]: choice } }), [commit])
  const setMultiAnswer = useCallback((group: string, choice: string, checked: boolean) => commit(previous => {
    const current = previous.multiAnswers?.[group] ?? []
    const next = checked ? current.includes(choice) ? current : [...current, choice] : current.filter(item => item !== choice)
    if (previous.multiAnswers?.[group] !== undefined && next === current) return previous
    return { ...previous, multiAnswers: { ...previous.multiAnswers, [group]: next } }
  }), [commit])
  const setField = useCallback((id: string, value: string) => {
    if (callbacks.current.secretFields.has(id)) return
    commit(previous => previous.fields?.[id] === value ? previous : { ...previous, fields: { ...previous.fields, [id]: value } })
  }, [commit])
  const setLocked = useCallback((locked: boolean) => commit(previous => previous.locked === locked ? previous : { ...previous, locked }), [commit])
  const setComponentValue = useCallback((key: string, value: unknown) => commit(previous => Object.is(previous.componentState?.[key], value) ? previous : { ...previous, componentState: { ...previous.componentState, [key]: value } }), [commit])
  const clear = useCallback(() => commit(previous => ({ ...previous, answers: {}, multiAnswers: {}, locked: false, componentState: { ...previous.componentState, '$round': Number(previous.componentState?.['$round'] ?? 0) + 1 } })), [commit])
  const answersState: AnswersState = {
    answers, multiAnswers, fields,
    secretFields, invalidNumericFields, registry: submissionRegistry, locked: state.locked === true, round: Number(state.componentState?.['$round'] ?? 0),
    setAnswer, setMultiAnswer, setField, clear, setLocked,
  }
  const owner = useMemo(() => ({ values: state.componentState ?? {}, getValue: (key: string, fallback: unknown) => Object.hasOwn(stateRef.current.componentState ?? {}, key) ? stateRef.current.componentState![key] : fallback, setValue: setComponentValue }), [state.componentState, setComponentValue])
  return <GenuiComponentStateContext.Provider value={owner}>
    <CopyPreviewContext.Provider value={copyPreviews}>
      <div className={css.block} data-genui>
        {computedSpec.title !== undefined && <div className={css.banner}>{renderInline(computedSpec.title)}</div>}
        <div className={css.col} style={{ gap: `${computedSpec.gap ?? 16}px` }}>
          {computedSpec.items.map((node, index) => <div key={`items[${index}]`} className={css.reveal} style={{ animationDelay: `${Math.min(index * 90, 720)}ms`, ...(!animateEntrance || initialState !== undefined ? { animation: 'none' } : {}) }} onAnimationEnd={event => { if (event.target === event.currentTarget) event.currentTarget.style.animation = 'none' }}>
            {renderNode(node, `items[${index}]`, onAction, 0, answersState)}
          </div>)}
        </div>
        {actionError !== null && <div role="alert">{t('action.failed')}: {actionError}</div>}
      </div>
    </CopyPreviewContext.Provider>
  </GenuiComponentStateContext.Provider>
}

/** A streaming instance adopts its first durable identity; leaving it remounts. */
export const GenuiBlock = memo(function GenuiBlock(props: GenuiBlockProps) {
  const [identity, setIdentity] = useState({ key: props.stateKey, generation: 0 })
  if (identity.key !== props.stateKey) setIdentity({ key: props.stateKey, generation: identity.generation + (identity.key === undefined ? 0 : 1) })
  return <GenuiRenderDiagnosticsProvider sourceId={props.diagnosticSourceId ?? props.stateKey ?? 'genui'} onDiagnostics={props.onRenderDiagnostics}>
    <GenuiRenderBoundary component="genui" resetKey={props.spec}><GenuiBlockInstance key={identity.generation} {...props} /></GenuiRenderBoundary>
  </GenuiRenderDiagnosticsProvider>
}, (a, b) =>
  a.stateKey === b.stateKey &&
  a.diagnosticSourceId === b.diagnosticSourceId &&
  a.animateEntrance === b.animateEntrance &&
  a.initialState === b.initialState &&
  a.onAction === b.onAction &&
  a.onStateChange === b.onStateChange &&
  a.onStateSnapshot === b.onStateSnapshot &&
  a.onRenderDiagnostics === b.onRenderDiagnostics &&
  specEquivalent(a.spec, b.spec))
