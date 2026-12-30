/**
 * Scoped type declarations for browser-page helpers injected by `page-helpers.js`
 * and Node-side contracts shared across `tools/desktop-qa/`.
 *
 * Kept as a module (has `export`) so page-only helpers never leak into the Node global scope
 * across `tsconfig.check.json`; only callbacks passed to `pageEvalHelpers` receive them.
 */

interface DshControlElement extends HTMLElement {
  disabled?: boolean;
  value?: string;
  checked?: boolean;
  select?: () => void;
}

interface DshInputInventoryRow {
  aria: string;
  ph: string;
  shown: boolean;
  type: string;
}

interface DshSkillsSnapshot {
  nav: boolean;
  active: boolean;
  dialog: boolean;
  heading: boolean;
  add: boolean;
}

interface DshMcpSnapshot {
  nav: boolean;
  active: boolean;
  dialog: boolean;
  heading: boolean;
  search: boolean;
  add: boolean;
}

interface DshModelsDiagnostic {
  dialog: boolean;
  active: boolean;
  rows: number;
  shownRows: number;
  identityRows: number;
  identityShown: boolean;
  identityText: boolean;
  alerts: number;
}

interface DshSavedCustomProvider {
  listed: boolean;
  configured: boolean;
  leak: boolean;
}

export interface DshPageHelpers {
  dshShown(el: Element | null | undefined): boolean;
  dshLabel(el: Element): string;
  dshSwitchChecked(el: Element | null | undefined): boolean | null;
  dshFind(pattern: string | RegExp, root?: ParentNode | null): DshControlElement | null;
  dshComposerSend(): DshControlElement | null;
  composerModelTrigger(): HTMLButtonElement | null;
  readonly VISION_PASS_RE: RegExp;
  readonly VISION_PRE_SEND_RE: RegExp;
  lastAssistantText(): string;
  dshQaPngFile(): File;
  dshAssignFile(input: HTMLInputElement | null | undefined, file: File | null | undefined): boolean;
  dshSetValue(
    el: HTMLInputElement | HTMLTextAreaElement | DshControlElement | null | undefined,
    value: string,
  ): boolean;
  dshComposerInput(): HTMLElement | null;
  dshComposerReady(): boolean;
  dshComposerIdle(): boolean;
  dshComposerText(): string;
  dshSelectComposerAll(el: HTMLElement): void;
  dshSetComposerText(value: string): Promise<boolean>;
  dshField(pattern: string | RegExp, root?: ParentNode | null): HTMLInputElement | HTMLTextAreaElement | null;
  dshCustomProviderCard(root?: ParentNode | null): HTMLElement | null;
  dshInputInventory(root?: ParentNode | null): DshInputInventoryRow[];
  dshDialog(): HTMLElement | null;
  dshDialogNamed(pattern: string | RegExp): HTMLElement | null;
  dshHeading(pattern: string | RegExp, root?: ParentNode | null): HTMLHeadingElement | null;
  dshSkillsSnapshot(): DshSkillsSnapshot;
  dshMcpSnapshot(): DshMcpSnapshot;
  dshModelsDiagnostic(route: string, name: string): DshModelsDiagnostic;
  dshSavedCustomProvider(route: string, name: string): DshSavedCustomProvider | null;
}

export interface DshHarnessWindow extends Window {
  shell: {
    listInstalledPlugins(): Promise<{
      ok?: boolean;
      plugins?: Array<{ name: string }>;
    }>;
  };
}

export interface QaWebContents {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  sendInputEvent?: (inputEvent: Electron.MouseInputEvent | Electron.KeyboardInputEvent) => void;
  insertText?: (text: string) => Promise<void> | void;
  focus?: () => void;
  isDestroyed?: () => boolean;
  focusedFrame?: unknown;
  debugger?: {
    isAttached(): boolean;
    attach(protocolVersion?: string): Promise<void> | void;
    sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
  };
  session?: Electron.Session;
}

export interface QaStep {
  name: string;
  ok: boolean;
  optional?: boolean;
  detail: string;
}

export interface QaRecorderOptions {
  tag?: string;
  maxDetail?: number;
  allowOptional?: boolean;
  logger?: (line: string) => void;
}

export type QaRecorder = (name: string, ok: boolean, detail?: unknown, optional?: boolean) => void;

export interface RemoteQaSnapshot {
  available?: boolean;
  enabled?: boolean;
  listening?: boolean;
  port?: number | null;
  mode?: string;
  lanReady?: boolean;
  relayConnected?: boolean;
  token?: string;
  urls?: Array<{ url?: string; pairingUrl?: string } | unknown>;
  error?: unknown;
}

export interface ReleaseUiWalkHelpers {
  pressEscape: (wc: Electron.WebContents) => Promise<unknown> | unknown;
  clickTitlebarButton: (wc: Electron.WebContents, pattern: string) => Promise<unknown> | unknown;
  surfacesPattern: string;
  terminalPattern: string;
  workspacePath?: string;
  skipWorkspaceConnect?: boolean;
  probeRemote?: () => Promise<RemoteQaSnapshot | null>;
}

export interface ReleaseUiWalkResult {
  ok: boolean;
  failed: string[];
  steps: QaStep[];
}
