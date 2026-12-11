export type DesktopCapability =
  | 'confirm'
  | 'show-secret'
  | 'html-preview'
  | 'state-read'
  | 'project-read';

export type ToolEffectLevel =
  | 'read'
  | 'local'
  | 'external'
  | 'destructive'
  | 'code';

export interface ToolEffectActionManifest {
  level: ToolEffectLevel;
  reason?: string;
}

export interface ToolEffectManifest {
  level: ToolEffectLevel;
  confirm?: boolean;
  reason?: string;
  actions?: Record<string, ToolEffectLevel | ToolEffectActionManifest>;
}

/**
 * Schema for the `dsh.desktop` manifest block in a plugin's `package.json`.
 */
export interface DesktopPluginManifest {
  /** Semver version or range declaring host Desktop API compatibility (e.g. `"1"` or `"^1.0.0"`). */
  desktopApiVersion?: string;
  /** Safe third-party desktop capabilities requested by this plugin (denied by default). */
  capabilities?: DesktopCapability[];
  /** Side-effect policy declarations for tools contributed by this plugin. */
  toolEffects?: Record<string, ToolEffectManifest>;
}

export interface DesktopClientOptions {
  /** Loopback desktop control URL. Defaults to `process.env.DSH_DESKTOP_INSTALL_URL`. */
  url?: string;
  /** Per-plugin scoped Bearer token. Defaults to `process.env.WISLE_PLUGIN_TOKEN`. */
  token?: string;
  /** Optional plugin identifier for diagnostics. */
  pluginId?: string;
  /** Optional custom fetch implementation. */
  fetchImpl?: typeof fetch;
}

export interface ConfirmRequest {
  tool: string;
  action?: string;
  effect: ToolEffectLevel;
  summary?: string;
  details?: string;
  scope?: string;
  unattended?: boolean;
}

export interface ConfirmResponse {
  ok: boolean;
  declined?: boolean;
  error?: string;
}

export interface ShowSecretRequest {
  secret: string;
  tool?: string;
  title?: string;
  label?: string;
  hint?: string;
}

export interface ShowSecretResponse {
  ok: boolean;
  error?: string;
}

export interface DesktopStateResponse {
  ok: boolean;
  version?: string;
  plugins?: string[];
  disabledPlugins?: string[];
  config?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DesktopClient {
  readonly apiVersion: string;
  confirm(params: ConfirmRequest): Promise<ConfirmResponse>;
  showSecret(params: ShowSecretRequest): Promise<ShowSecretResponse>;
  htmlPreview(payload: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  readState(): Promise<DesktopStateResponse>;
  readProject(query?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class DesktopSdkError extends Error {
  readonly status: number;
  readonly code: string;
  readonly capability?: string;
  readonly pluginId?: string;
  readonly body?: unknown;
  constructor(
    message: string,
    meta?: { status?: number; code?: string; capability?: string; pluginId?: string; body?: unknown },
  );
}

export declare const DESKTOP_API_VERSION: '1';
export declare const CAPABILITIES: Readonly<{
  CONFIRM: 'confirm';
  SHOW_SECRET: 'show-secret';
  HTML_PREVIEW: 'html-preview';
  STATE_READ: 'state-read';
  PROJECT_READ: 'project-read';
}>;
export declare const SUPPORTED_CAPABILITIES: readonly DesktopCapability[];

export declare function createDesktopClient(options?: DesktopClientOptions): DesktopClient;
