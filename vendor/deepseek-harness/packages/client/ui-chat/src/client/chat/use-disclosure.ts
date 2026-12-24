/** Bind independent disclosure state to a Chat seat's reset source. */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { DisclosureRecord, UseDisclosure } from '../contract/slots.ts'

/**
 * Open disclosures of one mounted Chat flow. Virtual scrolling unmounts rows outside the viewport,
 * so a row reads its earlier open state from here when it mounts again.
 */
export class DisclosureMemory {
  readonly #open = new Map<string, Set<string>>()
  readonly #mounted = new Set<string>()
  readonly #ends = new Map<string, Map<string, () => void>>()
  #live = false

  /**
   * Bind held work to the flow's lifetime.
   * @returns a disposer that ends the work of every row still scrolled away.
   */
  attach(): () => void {
    this.#live = true
    return () => {
      this.#live = false
      const held = [...this.#ends.values()].flatMap(ends => [...ends.values()])
      this.#ends.clear()
      for (const end of held) end()
    }
  }

  /**
   * Scope the open disclosures of one row.
   * @param rowKey - row identity, unique within the flow.
   * @returns the row's record; every call with one key shares the same state.
   */
  row(rowKey: string): DisclosureRecord {
    return {
      isOpen: id => this.#open.get(rowKey)?.has(id) === true,
      setOpen: (id, open) => {
        const ids = this.#open.get(rowKey)
        if (open) {
          if (ids === undefined) this.#open.set(rowKey, new Set([id]))
          else ids.add(id)
        } else if (ids?.delete(id) === true && ids.size === 0) this.#open.delete(rowKey)
      },
      release: (id) => { if (this.#mounted.has(rowKey)) this.row(rowKey).setOpen(id, false) },
      clear: () => { this.#open.delete(rowKey) },
      deferEnd: (id, end) => {
        if (!this.#live || this.#mounted.has(rowKey)) return false
        const ends = this.#ends.get(rowKey) ?? new Map<string, () => void>()
        ends.set(id, end)
        this.#ends.set(rowKey, ends)
        return true
      },
      mount: () => {
        this.#mounted.add(rowKey)
        this.#ends.delete(rowKey)
        return () => { this.#mounted.delete(rowKey) }
      },
    }
  }
}

/**
 * Own one disclosure, collapsed unless its record holds it open.
 * @param version - reset generation; unchanged generations retain open state.
 * @param record - the row's record that outlives this component; omission keeps the state local.
 * @param id - disclosure identity within the row; omission keeps the state local.
 * @returns the open state, an explicit setter, a toggle action, and the held end of its work.
 */
export function useDisclosure(id?: string): ReturnType<UseDisclosure>
export function useDisclosure(version?: number, record?: DisclosureRecord, id?: string): ReturnType<UseDisclosure>
export function useDisclosure(
  versionOrId: number | string = 0,
  record?: DisclosureRecord,
  id?: string,
): ReturnType<UseDisclosure> {
  const version = typeof versionOrId === 'number' ? versionOrId : 0
  const resolvedId = typeof versionOrId === 'string' ? versionOrId : id
  const [expandedVersion, setExpandedVersion] = useState<number | null>(() =>
    resolvedId !== undefined && record?.isOpen(resolvedId) === true ? version : null)
  const expanded = expandedVersion === version
  useEffect(() => {
    if (resolvedId !== undefined) record?.setOpen(resolvedId, expanded)
  }, [record, resolvedId, expanded])
  useEffect(() => {
    if (resolvedId !== undefined) return () => { record?.release(resolvedId) }
  }, [record, resolvedId])
  const setExpanded = useCallback((open: boolean) => {
    setExpandedVersion(open ? version : null)
  }, [version])
  const toggle = useCallback(() => {
    setExpandedVersion(previous => previous === version ? null : version)
  }, [version])
  const deferEnd = useCallback(
    (end: () => void) => resolvedId !== undefined && record?.deferEnd(resolvedId, end) === true, [record, resolvedId])
  return { expanded, setExpanded, toggle, deferEnd }
}

/**
 * Bind a Hook without subscribing until a component calls it.
 * @param reset - stable source whose version advances when the seat is hidden by its Turn.
 * @param record - the seat's record of open disclosures; omission keeps every state local.
 * @returns a Hook with independent open state for each invocation.
 */
export function bindDisclosure(reset: ObservableSnapshot<number>, record?: DisclosureRecord): UseDisclosure {
  const subscribe = (listener: () => void) => reset.subscribe(listener)
  const getSnapshot = () => reset.getSnapshot()
  return function useBoundDisclosure(id) {
    const version = useSyncExternalStore(subscribe, getSnapshot)
    return useDisclosure(version, record, id)
  }
}
