// Cordis-safe optional service lookup & reactive availability notifications.
//
// In real `@deepseek-ai/cordis` runtimes, both the `Context` proxy and traceable
// `Service` proxies throw `Error: cannot get property "<name>" without inject`
// on any direct property read (`ctx.uiSession`, `uiSession.sessionStatus`,
// `remote.subagents`, `remote.session`) whose service name is not declared in
// the fiber's `inject`. `ctx.get(name)` bypasses the inject guard safely and
// returns `undefined` when the service is absent or inactive.

import { useSyncExternalStore } from 'react';

export interface CordisCtxLike {
  readonly get?: (key: string) => unknown;
  readonly inject?: (deps: string[], callback: (scoped: unknown) => void) => unknown;
  readonly effect?: (callback: () => (() => void) | void, label?: string) => () => void;
}

const optionalServiceListeners = new Set<() => void>();
let optionalServicesVersion = 0;

export function notifyOptionalServicesChanged(): void {
  optionalServicesVersion += 1;
  for (const listener of [...optionalServiceListeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function subscribeOptionalServices(listener: () => void): () => void {
  optionalServiceListeners.add(listener);
  return () => {
    optionalServiceListeners.delete(listener);
  };
}

export function getOptionalServicesVersion(): number {
  return optionalServicesVersion;
}

export function useOptionalServicesVersion(): number {
  return useSyncExternalStore(
    subscribeOptionalServices,
    getOptionalServicesVersion,
    getOptionalServicesVersion,
  );
}

function readOwnValueProperty(obj: unknown, prop: string): unknown {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return undefined;
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    if (desc && 'value' in desc) {
      return desc.value;
    }
  } catch {
    // Ignore proxy descriptor traps that reject inspection.
  }
  return undefined;
}

/**
 * Safely read an optional Cordis service (including dot-qualified sub-services
 * like `uiSession.sessionStatus`, `remote.subagents`, and `remote.session`)
 * without ever triggering a Cordis `Context` or traceable `Service` inject trap.
 */
export function readOptionalService<T>(ctx: unknown, key: string): T | undefined {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function') || !key) {
    return undefined;
  }

  let getter: unknown;
  try {
    getter = (ctx as CordisCtxLike).get;
  } catch {
    getter = undefined;
  }

  if (typeof getter === 'function') {
    try {
      const resolved = (getter as (name: string) => unknown).call(ctx, key);
      if (resolved !== undefined && resolved !== null) {
        return resolved as T;
      }
    } catch (err) {
      console.warn(`[dsh-whale] Optional service "${key}" unavailable`, err);
    }

    const dotIdx = key.lastIndexOf('.');
    if (dotIdx > 0) {
      const parentKey = key.slice(0, dotIdx);
      const childProp = key.slice(dotIdx + 1);
      const parent = readOptionalService<Record<string, unknown>>(ctx, parentKey);
      // Only inspect own data properties on the parent object: on plain test doubles
      // `{ uiSession: { sessionStatus } }` this resolves the nested mock cleanly,
      // while on a real Cordis traceable Service proxy `Object.getOwnPropertyDescriptor`
      // forwards to the raw target without invoking the sub-service `get` trap.
      const nested = readOwnValueProperty(parent, childProp);
      return nested !== undefined && nested !== null ? (nested as T) : undefined;
    }

    const own = readOwnValueProperty(ctx, key);
    return own !== undefined && own !== null ? (own as T) : undefined;
  }

  // Plain non-Cordis mock context without `.get()`: walk dot segments safely.
  let current: unknown = ctx;
  for (const segment of key.split('.')) {
    if (!current || (typeof current !== 'object' && typeof current !== 'function')) {
      return undefined;
    }
    try {
      current = (current as Record<string, unknown>)[segment];
    } catch (err) {
      console.warn(`[dsh-whale] Optional service "${key}" direct lookup blocked`, err);
      return undefined;
    }
    if (current === undefined || current === null) {
      return undefined;
    }
  }
  return current as T;
}

function disposeHandle(handle: unknown): void {
  if (!handle) return;
  try {
    if (typeof handle === 'function') {
      (handle as () => void)();
    } else if (typeof (handle as { dispose?: unknown }).dispose === 'function') {
      (handle as { dispose: () => void }).dispose();
    }
  } catch {
    // Best-effort cleanup on unload.
  }
}

/**
 * Watch optional Cordis services via child `ctx.inject([key], ...)` fibers so
 * React hooks re-resolve and subscribe reactively whenever optional services
 * activate or reload, without blocking plugin boot when any are absent.
 */
export function watchOptionalServices(
  ctx: CordisCtxLike | null | undefined,
  serviceKeys: readonly string[],
): () => void {
  if (!ctx || typeof ctx.inject !== 'function' || serviceKeys.length === 0) {
    return () => {};
  }
  const handles: unknown[] = [];
  for (const key of serviceKeys) {
    try {
      const handle = ctx.inject([key], (scoped) => {
        const scopedLike = scoped as CordisCtxLike | null | undefined;
        if (typeof scopedLike?.effect === 'function') {
          scopedLike.effect(() => {
            notifyOptionalServicesChanged();
            return () => {
              notifyOptionalServicesChanged();
            };
          }, `dsh-whale: watch optional service ${key}`);
        } else {
          notifyOptionalServicesChanged();
        }
      });
      handles.push(handle);
    } catch (err) {
      console.warn(`[dsh-whale] Failed to watch optional service "${key}"`, err);
    }
  }
  return () => {
    for (const handle of handles) {
      disposeHandle(handle);
    }
  };
}
