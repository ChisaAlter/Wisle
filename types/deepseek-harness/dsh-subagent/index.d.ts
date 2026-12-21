/**
 * Tracked ambient declarations for Harness `@deepseek-ai/dsh-subagent`
 * worktree helpers used by desktop plugins under `tsconfig.check.json`.
 *
 * @module @deepseek-ai/dsh-subagent
 */
export type SubagentWorktreeBaseMode = 'head' | 'working-tree';

export interface SubagentWorktreeSpec {
  readonly path: string;
  readonly childCwd?: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly repoRoot: string;
  readonly gitCommonDir: string;
  readonly baseMode: SubagentWorktreeBaseMode;
  readonly seedRef?: string;
}

export interface CreateSubagentWorktreeOptions {
  readonly nameHint?: string;
  readonly poolDir?: string;
  readonly signal?: AbortSignal;
  readonly baseMode?: SubagentWorktreeBaseMode;
  readonly maxDirtyFiles?: number;
  readonly maxDirtyBytes?: number;
}

export declare function createIsolatedSubagentWorktree(
  cwd: string,
  options?: CreateSubagentWorktreeOptions,
): Promise<SubagentWorktreeSpec>;

export declare function rollbackIsolatedSubagentWorktree(
  spec: SubagentWorktreeSpec,
): Promise<void>;
