// Only the public surface used by the pinned shortcuts-protocol.mjs bridge.
// Physical key types are shared directly with the client and require no built lib.
import type {
  NormalizedBinding, ShortcutBinding, ShortcutPlatform, ShortcutProfile,
  bindingKey, presentBinding,
} from '../../vendor/deepseek-harness/packages/client/shortcuts/src/binding.ts';

export type { NormalizedBinding, ShortcutPlatform };
export type MenuBinding = { binding: NormalizedBinding; accelerator?: string };
export type View = Pick<Electron.WebContentsView, 'webContents'>;
export type Definition = {
  id: string;
  defaults: Readonly<Partial<Record<ShortcutProfile, ShortcutBinding>>>;
  fixed?: readonly ShortcutBinding[];
};
type Document = {
  schemaVersion: 1 | 2;
  profiles: Readonly<Partial<Record<ShortcutProfile, Readonly<Record<string, ShortcutBinding | null>>>>>;
};
export type Snapshot = {
  revision: string;
  document: Document;
  status: 'loading' | 'ready' | 'unreadable';
};
type Edit = { type: 'set'; id: string; binding: ShortcutBinding | null }
  | { type: 'reset'; id: string } | { type: 'reset-all' };

export interface Persistence {
  setDefinitions(definitions: readonly Definition[] | null): void;
  readCurrent(): Promise<Snapshot>;
  edit(edit: Edit, revision: string): Promise<{ status: string; snapshot: Snapshot }>;
  dispose(): void;
}

export interface Protocol {
  ShortcutPersistence: new (
    storage: { read(): Promise<string | null>; write(raw: string): Promise<void> },
    runtime: 'desktop', platform: ShortcutPlatform, rereadBeforeWrite: boolean, publish: (snapshot: Snapshot) => void,
  ) => Persistence;
  parseShortcutDocument(raw: string): Document | 'invalid' | 'future';
  parseShortcutDefinitions(input: unknown): readonly Definition[];
  parseShortcutEdit(input: unknown): Edit;
  effectiveShortcuts(definitions: readonly Definition[], document: Document, runtime: 'desktop', platform: ShortcutPlatform):
    readonly { id: string; binding: NormalizedBinding | null; issue: string | null; conflicts: readonly string[] }[];
  presentBinding: typeof presentBinding;
  bindingKey: typeof bindingKey;
}
