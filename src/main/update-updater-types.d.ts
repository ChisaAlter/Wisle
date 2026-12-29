import type { NsisUpdater } from 'electron-updater';
import type { DownloadUpdateOptions, UpdateInfoAndProvider } from 'electron-updater/out/AppUpdater';
import type { AppAdapter } from 'electron-updater/out/AppAdapter';
import type { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper';
import type { Logger } from 'electron-updater/out/types';
import type { InstallTarget } from './update-types';

export type DeltaTarget = InstallTarget & Required<Pick<InstallTarget, 'checksumUrl' | 'updaterMetadataUrl' | 'blockmapUrl'>>;
export type DeltaError = { ok: false; reason: string; message?: string; detail?: string };
export type DeltaResult = DeltaError | {
  ok: true; installer: string; differential: boolean; downloadPercent: number | null; version: string;
};
export type PreparedBase = DeltaError | { ok: true; blockmapUrl?: string };
export type BaseRelease = Pick<InstallTarget, 'tag' | 'assetName' | 'assetSize' | 'checksumUrl' | 'blockmapUrl'>;

export type Cache = Pick<DownloadedUpdateHelper, 'cacheDir' | 'cacheDirForPendingUpdate'> & {
  getUpdateInfoFile?(): string;
};

// The Electron and Node executors share this subset of the request interface.
export interface UpdateRequest extends NodeJS.EventEmitter {
  end(): void;
  abort?(): void;
  destroy?(error?: Error): void;
}
export interface RequestExecutor {
  createRequest(options: { headers?: import('node:http').OutgoingHttpHeaders },
    callback: (response: import('node:http').IncomingMessage) => void): UpdateRequest;
}

// electron-updater 6.8.11 omits runtime members from its public declarations.
// Keep the pinned NSIS integration here, including the QA adapter entry points.
type Constructor<T> = new (...args: ConstructorParameters<typeof NsisUpdater>) => T;
type PublicUpdater = Pick<NsisUpdater, keyof NsisUpdater>;
export type PublicConstructor = Constructor<PublicUpdater>;
export type PinnedConstructor = Constructor<Updater>;
export interface Updater extends PublicUpdater {
  app: AppAdapter;
  confirmedDownloadTarget?: DeltaTarget;
  httpExecutor?: RequestExecutor;
  updateInfoAndProvider: UpdateInfoAndProvider;
  downloadPromise: ReturnType<NsisUpdater['downloadUpdate']> | null;
  checkForUpdatesPromise: ReturnType<NsisUpdater['checkForUpdates']> | null;
  createProviderRuntimeOptions(): object;
  getOrCreateDownloadHelper(): Promise<Cache>;
  doDownloadUpdate(options: DownloadUpdateOptions): Promise<string[]>;
  differentialDownloadInstaller(...args: Parameters<NsisUpdater['differentialDownloadInstaller']>): Promise<boolean>;
  doInstall: NsisUpdater['doInstall'];
  install: NsisUpdater['install'];
}

export interface UpdaterDeps {
  autoUpdater?: Updater;
  isPackaged?: boolean;
  platform?: string;
  signal?: AbortSignal;
  onBasePreparation?(): void;
  prepareDifferentialBase?(updater: Updater, target: InstallTarget, deps: UpdaterDeps): Promise<PreparedBase>;
  resolveCurrentRelease?(route: string, tag: string, options: { installedVersion: string; signal?: AbortSignal }): Promise<BaseRelease | null>;
  CancellationToken?: new () => NonNullable<Parameters<NsisUpdater['downloadUpdate']>[0]>;
  logger?: Partial<Logger>;
  setTimeout?(callback: () => void, ms: number): NodeJS.Timeout;
  clearTimeout?: typeof clearTimeout;
  requestSetTimeout?: UpdaterDeps['setTimeout'];
  requestClearTimeout?: typeof clearTimeout;
}
