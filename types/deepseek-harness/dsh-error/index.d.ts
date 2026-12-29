// Host surface used by the placement plugin, from packages/util/error/src/index.ts.
export declare class HarnessError extends Error {
  readonly code: string;
  constructor(message: string, code: string, options?: ErrorOptions);
}
