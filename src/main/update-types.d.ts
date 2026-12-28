import type { ChildProcess, spawn } from 'node:child_process';
import type { renameWithRetry } from '../shared/fs-safe';

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface Release {
  tag_name?: string;
  name?: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string;
  html_url?: string;
  assets?: ReleaseAsset[];
  published_at?: string;
  created_at?: string;
}

export interface InstallTarget {
  assetUrl: string;
  assetName: string;
  tag?: string;
  assetSize?: number;
  updaterMetadataUrl?: string;
  blockmapUrl?: string;
  checksumUrl?: string;
  htmlUrl?: string;
  route?: string;
  version?: string;
  latest?: string;
  status?: string;
  message?: string;
}

type InstallGate = { ok: boolean; cancelled?: boolean; code?: string; message?: string } | void;

export interface InstallOptions {
  signal?: AbortSignal;
  userDataDir?: string;
  platform?: NodeJS.Platform;
  expectedCheck?: InstallTarget;
  downloadMode?: 'full' | 'delta';
  renameOptions?: Parameters<typeof renameWithRetry>[2];
  updaterDeps?: Parameters<typeof import('./update-updater').downloadLatestViaUpdater>[2];
  spawn?: typeof spawn;
  installerArgs?: string[];
  quitAfterInstall?: boolean;
  openPath?(file: string): Promise<string>;
  confirmUnverified?(target: InstallTarget): boolean | Promise<boolean>;
  beforeInstall?(context: { dest: string }): InstallGate | Promise<InstallGate>;
  onInstallerLaunch?(child: ChildProcess): void;
  taskProtection?: {
    coordinate(action: 'update', options: {
      terminal: boolean; preConfirmed: boolean; force: boolean; drainTimeoutMs: number;
      commit(): Promise<void>;
    }): Promise<{ proceeded: boolean; code?: string }>;
  };
}

export interface TransferResult {
  downloadMode?: 'full' | 'delta';
  updater?: boolean;
  differential?: boolean;
  downloadPercent?: number | null;
}
