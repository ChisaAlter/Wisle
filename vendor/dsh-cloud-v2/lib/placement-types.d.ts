// Internal Host contracts. No Electron credentials or transport URLs enter session payloads.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session-persistence';

export interface Entity { entityKind: string; entityId: string }
export interface Operation extends Entity { opId: string }
export interface Migration {
  idempotencyKey: string;
  manifestSha256: string;
  dispositions: (Entity & {
    disposition: string; unfreezeRequired?: boolean; operationId: string; leaseEpoch: number;
  })[];
}

export interface Attachment {
  attachmentId: string;
  bytes: number;
  mediaType: string;
  name?: string;
  width?: number;
  height?: number;
}
export interface AttachmentStore {
  readImage(ref: Attachment): Promise<{data: Uint8Array}>;
  readFileStream(ref: Attachment): AsyncIterable<Uint8Array>;
  saveImage(spec: {data: Uint8Array; name?: string; mediaType: string}): Promise<Attachment>;
  saveFile(spec: {data: Uint8Array; name?: string}): Promise<Attachment>;
}
export interface Workspace {
  entries: {path: string; mode: number; contentBase64: string}[];
}
export interface ProjectOrigin {
  workspaceId: string;
  title?: string;
  directory: string;
  files: {path: string; hash: string}[];
}
interface RegisteredProject {
  id: string;
  path: string;
  title?: string;
  sessionIds: readonly string[];
  attachSession(id: string): Promise<void>;
}
export interface Teammate { botId: string; folder: string }
export interface Bundle {
  workspace?: Workspace;
  teammate?: Teammate;
  attachments: {kind: string; sha256: string; bytes: number}[];
  blobs: Record<string, string>;
  session: {
    jsonl: string;
    throughSeq: number;
    metadata: {
      createdAtMs: number;
      lineage: {
        isSeeded: boolean; delegationDepth: number; inheritedEventCount: number;
        agentPreset?: string; parentSessionId?: string; origin: string;
      };
    };
  };
}
export interface Shadow extends Operation {
  rawSessionId: string;
  targetInstanceId: string;
  rootDigest: string;
  bundle: Bundle;
  workspaceDigest?: string;
  worktreePath?: string;
  returnFrom?: {opId: string; entityId: string; snapshotDigest: string};
}
export interface Fork extends Operation {
  forkedFrom: Operation;
  sourceEntityId: string;
  newEntityId: string;
  snapshot: Bundle;
  snapshotDigest: string;
  automationsPaused: boolean;
}
interface Proof {
  opId: string; rootDigest: string;
}
export interface Commit extends Operation {
  localGen: number; serverEpoch: number; state: string; targetKey: string;
  ownerNodeId: string; frozenSnapshotDigest?: string; rawSessionId: string;
  localShadowActivate: boolean;
  handoffCert?: Proof & Entity & { toGen: number; dstNodeId: string; signature: string };
  v1Receipt?: Proof & { kind: string; terminalState: string; serverEpoch: number };
}
interface Handle {
  header: SessionHeader;
  inheritedEventCount: number;
  read(): Promise<{events: SessionEvent[]}>;
  append(events: SessionEvent[]): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}
interface Persistence {
  flush(): Promise<void>;
  stat(id: string): Promise<unknown>;
  open(id: string, mode: 'read' | 'write'): Promise<Handle>;
  create(header: SessionHeader, options: {inheritedEventCount: number}): Promise<Handle>;
}
interface WhalePlacement {
  ownsSession(id: string): Promise<boolean>;
  source(id: string): Promise<{sessionId: string; epoch?: number}>;
  freeze(id: string, operation: string, epoch: number, sessionId: string): Promise<Teammate>;
  unfreeze(id: string, operation: string, epoch: number): Promise<void>;
  retire(req: Commit, epoch: number): Promise<void>;
  verify(id: string, bot: Teammate): Promise<void>;
  fork(req: Fork, id: string): Teammate;
  activate(req: Operation & {rawSessionId: string; ownerNodeId: string; serverEpoch: number}, bot: Teammate): Promise<void>;
}
export interface Host {
  workspaceRegistry: {
    list(): readonly RegisteredProject[];
    get(id: string): RegisteredProject | undefined;
    create(path: string): Promise<RegisteredProject>;
    resolveByPath(path: string): Promise<RegisteredProject | undefined>;
  };
  sessionPersistence: Persistence;
  attachments: AttachmentStore;
  agents: {get(id: string): {status: string} | undefined};
  waterfall(name: 'workspace/session-activity', input: {sessionId: string}, fallback: () => Promise<never[]>): Promise<unknown[]>;
  get(name: 'whalePlacement'): WhalePlacement | undefined;
  get(name: 'workspaceController'): { readonly scratchCwd: string } | undefined;
  get(name: 'sessionController'): {
    resolveAgent(id: string): Promise<{ agent: { id: string } } | { error: unknown }>;
  } | undefined;
  provide(name: 'entityPlacement', service: {assertWritable(entity: Entity): void}): void;
  on(name: 'agent/pre-step', handler: (event: {agent: {id: string}}, next: () => Promise<unknown>) => Promise<unknown>): void;
  effect(install: () => () => void | Promise<void>, label?: string): void;
  webServer: {register(route: {kind: 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>}): () => void};
}
export type Store = ReturnType<typeof import('./placement-store.js').openPlacementStore>;
