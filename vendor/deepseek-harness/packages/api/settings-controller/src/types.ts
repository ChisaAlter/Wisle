/**
 * Browser-safe failure, streaming, and model catalog vocabulary of the configuration
 * surfaces this package serves. The redacted views live with their seam in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

import type {
  AuthorizationNotice,
  AuthorizationStatus,
  AuthorizationWirePrompt,
} from '@deepseek-ai/dsh-authorization/types'
import type { LlmModelBadge } from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write or record deletion, for
     * example because the stored document no longer parses. The details name
     * only the reference or key, never the value or payload.
     */
    'credential/rejected': { readonly ref: string } | { readonly key: string }
    /** Default-model initialization cannot inspect configured provider API keys. */
    'models/provider-credentials-unavailable': Record<string, never>
    /** The account provider lists no model to save as the default. */
    'models/provider-models-unavailable': { readonly provider: string }
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}

export type { AuthorizationWirePrompt }

/**
 * Wire-safe stream frame emitted by `authorization.start()`.
 */
export type AuthorizationStreamEvent =
  | { readonly type: 'notice'; readonly notice: AuthorizationNotice }
  | { readonly type: 'prompt'; readonly promptId: string; readonly prompt: AuthorizationWirePrompt }
  | { readonly type: 'prompt-withdrawn'; readonly promptId: string }
  | { readonly type: 'done'; readonly status: AuthorizationStatus }
  | { readonly type: 'error'; readonly code: string; readonly message: string }

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** Provider-resolved combined request and response capacity, in tokens. */
  readonly contextWindow?: number
  /** Provider-resolved default output cap, in tokens. */
  readonly maxTokens?: number
  readonly reasoning?: ModelReasoning
  /** Declared request modalities; the vision picker filters on `'image'`. */
  readonly inputModalities?: readonly string[]
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Exact model route saved as the deployment default. */
export interface ModelCatalogSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelCatalogSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}
