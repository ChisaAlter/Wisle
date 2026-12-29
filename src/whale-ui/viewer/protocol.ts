export const WHALE_CHANNEL = 'whale-ui' as const;
export const WHALE_VERSION = 2 as const;
export const WHALE_FRAME_PREFIX = 'whale-ui:';
export type SourceLanguage = 'whale-ui';
export type InteractionState = Record<string, unknown>;
export type WhaleTheme = { appearance: 'light' | 'dark'; variables: Record<string, string> };
export type ResourcePath = '/api/wiki' | '/api/image-search' | '/api/street-route';
export type WhaleActionName = 'assistant' | 'open-url' | 'clipboard' | 'download' | 'open-file';
export type WhaleCapabilities = {
  actions?: WhaleActionName[];
  resources?: ResourcePath[];
  offline?: boolean;
};
export type ActionResult = { ok: true } | { ok: false; error: string };
export type Diagnostic = { phase: 'parse' | 'evaluate' | 'render' | 'action' | 'state'; code: string; message: string; path?: string };
export type PanelOperation = { sourceId: string; order: number[]; append: boolean; spec: Record<string, unknown> };

export const MAX_STATE_PATCH_KEYS = 64;
export const STATE_PATCH_KEY_PATTERN = /^\$[\p{ID_Start}_][\p{ID_Continue}_]*$/u;
export const DEFAULT_WHALE_CAPABILITIES: Required<WhaleCapabilities> = {
  actions: ['assistant', 'open-url', 'clipboard', 'download'],
  resources: ['/api/wiki', '/api/image-search', '/api/street-route'],
  offline: false,
};

const VALID_ACTIONS = new Set<string>([...DEFAULT_WHALE_CAPABILITIES.actions, 'open-file']);
const VALID_RESOURCES = new Set<string>(DEFAULT_WHALE_CAPABILITIES.resources);

export function resolveWhaleCapabilities(capabilities?: WhaleCapabilities): Required<WhaleCapabilities> {
  if (!capabilities) return DEFAULT_WHALE_CAPABILITIES;
  return {
    actions: capabilities.actions ? [...capabilities.actions] : [...DEFAULT_WHALE_CAPABILITIES.actions],
    resources: capabilities.resources ? [...capabilities.resources] : [...DEFAULT_WHALE_CAPABILITIES.resources],
    offline: capabilities.offline === true,
  };
}

type Envelope = { channel: typeof WHALE_CHANNEL; version: typeof WHALE_VERSION; instanceId: string };
export type HostMessage = Envelope & (
  | { type: 'render'; program: string; language: SourceLanguage; streaming: boolean; state: InteractionState; theme: WhaleTheme; locale: 'zh' | 'en'; panel?: boolean; density?: 'coarse' | 'default'; capabilities?: WhaleCapabilities }
  | { type: 'context'; theme?: WhaleTheme; locale?: 'zh' | 'en'; density?: 'coarse' | 'default'; panel?: boolean; capabilities?: WhaleCapabilities }
  | { type: 'state-patch'; patch: InteractionState }
  | { type: 'resource-response'; requestId: string; status: number; body: unknown }
  | { type: 'action-response'; requestId: string; result: ActionResult }
  | { type: 'bundle-response'; requestId: string; name: string; base64?: string; error?: string }
);
export type ViewerMessage = Envelope & (
  | { type: 'ready' }
  | { type: 'height'; height: number }
  | { type: 'title'; title: string }
  | { type: 'state'; state: InteractionState }
  | { type: 'action'; requestId: string; action: 'assistant'; message: string; formState?: unknown; context?: unknown }
  | { type: 'action'; requestId: string; action: 'open-url'; url: string }
  | { type: 'action'; requestId: string; action: 'clipboard'; text: string }
  | { type: 'action'; requestId: string; action: 'download'; filename: string; mime: string; content: string }
  | { type: 'action'; requestId: string; action: 'open-file'; path: string; line?: number }
  | { type: 'diagnostics'; program: string; complete: boolean; diagnostics: Diagnostic[] }
  | { type: 'panel'; operation: PanelOperation }
  | { type: 'resource'; requestId: string; path: ResourcePath; query: Record<string, string> }
  | { type: 'bundle'; requestId: string; name: string }
);
export type ViewerEvent = ViewerMessage extends infer Message ? Message extends Envelope ? Omit<Message, keyof Envelope> : never : never;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWhaleTheme(value: unknown): value is WhaleTheme {
  return isRecord(value)
    && (value.appearance === 'light' || value.appearance === 'dark')
    && isRecord(value.variables);
}

function isLocale(value: unknown): value is 'zh' | 'en' {
  return value === 'zh' || value === 'en';
}

function isDensity(value: unknown): value is 'coarse' | 'default' {
  return value === 'coarse' || value === 'default';
}

export function isWhaleCapabilities(value: unknown): value is WhaleCapabilities {
  if (!isRecord(value)) return false;
  if (value.actions !== undefined && (!Array.isArray(value.actions) || !value.actions.every(item => typeof item === 'string' && VALID_ACTIONS.has(item)))) return false;
  if (value.resources !== undefined && (!Array.isArray(value.resources) || !value.resources.every(item => typeof item === 'string' && VALID_RESOURCES.has(item)))) return false;
  if (value.offline !== undefined && typeof value.offline !== 'boolean') return false;
  return true;
}

export function isStatePatch(value: unknown): value is InteractionState {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.length <= MAX_STATE_PATCH_KEYS && keys.every(key => STATE_PATCH_KEY_PATTERN.test(key));
}

function isContextMessage(value: Record<string, unknown>): boolean {
  const hasField = value.theme !== undefined || value.locale !== undefined || value.density !== undefined
    || value.panel !== undefined || value.capabilities !== undefined;
  if (!hasField) return false;
  if (value.theme !== undefined && !isWhaleTheme(value.theme)) return false;
  if (value.locale !== undefined && !isLocale(value.locale)) return false;
  if (value.density !== undefined && !isDensity(value.density)) return false;
  if (value.panel !== undefined && typeof value.panel !== 'boolean') return false;
  if (value.capabilities !== undefined && !isWhaleCapabilities(value.capabilities)) return false;
  return true;
}

export function isHostMessage(value: unknown, instanceId: string): value is HostMessage {
  if (!isRecord(value) || value.channel !== WHALE_CHANNEL || value.version !== WHALE_VERSION || value.instanceId !== instanceId) return false;
  if (value.type === 'render') {
    return typeof value.program === 'string' && typeof value.streaming === 'boolean'
      && value.language === 'whale-ui'
      && isRecord(value.state) && isWhaleTheme(value.theme) && isLocale(value.locale)
      && (value.panel === undefined || typeof value.panel === 'boolean')
      && (value.density === undefined || isDensity(value.density))
      && (value.capabilities === undefined || isWhaleCapabilities(value.capabilities));
  }
  if (value.type === 'context') return isContextMessage(value);
  if (value.type === 'state-patch') return isStatePatch(value.patch);
  if (typeof value.requestId !== 'string') return false;
  if (value.type === 'resource-response') return Number.isInteger(value.status) && Number(value.status) >= 200 && Number(value.status) <= 599;
  if (value.type === 'action-response') return isRecord(value.result) && typeof value.result.ok === 'boolean';
  return value.type === 'bundle-response' && typeof value.name === 'string'
    && (typeof value.base64 === 'string' || typeof value.error === 'string');
}
