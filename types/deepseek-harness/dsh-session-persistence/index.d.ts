// The plugin passes a decoded event batch through the host's storage validator.
// The host owns the event vocabulary and validates each event's data at runtime.
export interface SessionHeader {
  version: 4;
  id: string;
  createdAt: number;
  cwd?: string;
  isSeeded: boolean;
  delegationDepth: number;
  parentSession?: string;
  origin?: string;
  agentPreset?: string;
}
export interface SessionEvent {
  seq: number;
  time: number;
  type: string;
  data?: unknown;
}
export declare function validateStoredEvents(meta: SessionHeader, events: SessionEvent[]): SessionEvent[];
