'use strict';

/**
 * Native command-management dialogs; only fixed installation locations reach the worker.
 * Ported from vendor/deepseek-harness/apps/desktop/src/command-management.ts.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const { isAbsolute, join, normalize, win32 } = require('node:path');
const { userInfo } = require('node:os');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const STRIPPED_ENV_PATTERN = /KEY|SECRET|TOKEN|PASSWORD|^NODE_OPTIONS$|^NODE_PATH$/iu;

class CommandWorkerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'CommandWorkerError';
    this.code = code;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip secrets and Node loader overrides from worker child process environments.
 * @param {NodeJS.ProcessEnv} [sourceEnv]
 * @returns {Record<string, string>}
 */
function sanitizeWorkerEnv(sourceEnv = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && !STRIPPED_ENV_PATTERN.test(name)) {
      env[name] = value;
    }
  }
  return env;
}

/**
 * Locate the bundled Node executable under `resources` matching Wisle's `bundledNodeBin()` layout.
 * @param {string} resources
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
function resolveWorkerNode(resources, platform = process.platform) {
  const candidates = platform === 'win32'
    ? [
        join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
        join(resources, 'node.exe'),
      ]
    : [
        join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node'),
        join(resources, 'node'),
      ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

/**
 * @typedef {{
 *   fingerprint: string,
 *   managed: boolean,
 *   available: boolean,
 *   destination: string,
 *   launcher: string,
 *   target?: string,
 *   activeCommand?: string,
 *   backup?: string,
 *   preservedBackup?: string,
 *   occupied: boolean,
 *   selectionUnknown?: boolean,
 * }} CommandState
 */

/**
 * @typedef {{
 *   managed: boolean,
 *   available: boolean,
 *   destination: string,
 *   activeCommand?: string,
 *   target?: string,
 *   selectionUnknown?: boolean,
 * }} CommandPresentation
 */

/**
 * @param {Record<string, unknown>} value
 * @returns {Partial<Pick<CommandState, 'target' | 'activeCommand' | 'backup' | 'preservedBackup'>>}
 */
function parseOptionalDetails(value) {
  /** @type {Record<string, string>} */
  const details = {};
  for (const name of ['target', 'activeCommand', 'backup', 'preservedBackup']) {
    const field = value[name];
    if (field === undefined || field === null) continue;
    if (typeof field !== 'string') throw new Error('Invalid command-manager detail.');
    details[name] = field;
  }
  return details;
}

/**
 * @param {unknown} value
 * @param {NodeJS.Platform} platform
 * @returns {CommandState}
 */
function parseState(value, platform) {
  const validCore = isRecord(value)
    && typeof value.fingerprint === 'string'
    && /^[a-f0-9]{64}$/u.test(value.fingerprint)
    && typeof value.managed === 'boolean'
    && typeof value.available === 'boolean';
  if (!validCore) throw new Error('Invalid command-manager response.');
  const destination = platform === 'win32' && typeof value.directory === 'string'
    ? join(value.directory, 'dsh.cmd')
    : value.destination;
  const launcher = platform === 'win32' ? destination : value.launcher;
  if (typeof destination !== 'string' || !isAbsolute(destination)
    || typeof launcher !== 'string' || !isAbsolute(launcher)) {
    throw new Error('Invalid command-manager locations.');
  }
  const details = parseOptionalDetails(value);
  return {
    fingerprint: /** @type {string} */ (value.fingerprint),
    managed: /** @type {boolean} */ (value.managed),
    available: /** @type {boolean} */ (value.available),
    destination,
    launcher,
    occupied: platform === 'win32' ? typeof details.activeCommand === 'string' : value.kind !== 'missing',
    ...details,
  };
}

/**
 * @param {string} text
 * @param {string} value
 */
function format(text, value) {
  return text.replace('{path}', value);
}

/**
 * @param {string} left
 * @param {string} right
 * @param {NodeJS.Platform} platform
 */
function sameCommand(left, right, platform) {
  return platform === 'win32'
    ? win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase()
    : normalize(left) === normalize(right);
}

/**
 * Describe installation state using Desktop-owned copy.
 * @param {CommandPresentation} state
 * @param {Record<string, string>} messages
 * @param {NodeJS.Platform} platform
 * @returns {Record<string, any>}
 */
function presentCommandManagement(state, messages, platform) {
  const other = state.activeCommand !== undefined && !sameCommand(state.activeCommand, state.destination, platform);
  const detail = [
    format(messages.cliCommandLocation, state.destination),
    ...(state.activeCommand === undefined ? [] : [format(messages.cliCommandSelected, state.activeCommand)]),
    ...(state.target === undefined ? [] : [format(messages.cliCommandTarget, state.target)]),
    ...(other ? [messages.cliCommandShadowed] : []),
    ...(state.selectionUnknown ? [messages.cliCommandSelectionUnknown] : []),
  ].join('\n\n');
  return {
    type: other ? 'warning' : 'info',
    title: messages.cliCommandTitle,
    message: state.managed
      ? (state.available ? messages.cliCommandInstalled : messages.cliCommandBroken)
      : messages.cliCommandNotInstalled,
    detail,
    buttons: state.managed
      ? [messages.cliCommandClose, messages.cliCommandRepair, messages.cliCommandRemove]
      : [messages.cliCommandInstall, messages.cancel],
    defaultId: 0,
    cancelId: state.managed ? 0 : 1,
  };
}

/**
 * Probe the user's login shell on macOS to detect shadowing `dsh` binaries.
 * @param {{
 *   execFile?: (file: string, args: string[], options: Record<string, any>) => Promise<{ stdout: string }>,
 *   userInfo?: typeof userInfo,
 * }} [deps]
 * @returns {Promise<{ activeCommand?: string, selectionUnknown?: boolean }>}
 */
async function probeShellCommand(deps = {}) {
  const info = (deps.userInfo || userInfo)();
  const shell = info.shell;
  if (!shell) return { selectionUnknown: true };
  const script = "printf '\\0DSH_COMMAND\\0'; command -v dsh; printf '\\0'";
  const exec = deps.execFile || execFileAsync;
  const { stdout } = await exec(shell, ['-ilc', script], {
    timeout: 5000,
    maxBuffer: 65536,
    env: sanitizeWorkerEnv(process.env),
  });
  const value = stdout.split('\0DSH_COMMAND\0')[1]?.split('\0')[0]?.trim();
  if (value === undefined) return { selectionUnknown: true };
  if (value === '') return {};
  return isAbsolute(value) && !/[\r\n]/u.test(value)
    ? { activeCommand: value }
    : { selectionUnknown: true };
}

/**
 * One visible operation; updater preparation waits for its started worker to finish.
 */
class DesktopCommandManager {
  /**
   * @param {{
   *   resources: string,
   *   isPackaged: boolean,
   *   isInstalledLocation: () => boolean,
   *   isInstalling: () => boolean,
   *   isQuitting: () => boolean,
   *   messages: () => Record<string, string>,
   *   show: (options: Record<string, any>) => Promise<{ response: number }>,
   *   platform?: NodeJS.Platform,
   *   resolveNode?: (resources: string, platform: NodeJS.Platform) => string,
   *   resolveEntry?: (resources: string) => string,
   *   execFile?: (file: string, args: string[], options: Record<string, any>) => Promise<{ stdout: string }>,
   *   userInfo?: typeof userInfo,
   * }} options
   */
  constructor(options) {
    this.options = options;
    /** @type {Promise<void> | undefined} */
    this.operation = undefined;
  }

  /** @returns {NodeJS.Platform} */
  get platform() {
    return this.options.platform || process.platform;
  }

  /** Open or join the command-management operation. */
  show() {
    if (!this.operation) {
      this.operation = this.run().finally(() => {
        this.operation = undefined;
      });
    }
    return this.operation;
  }

  /** Wait for a command operation already started by the user. */
  async idle() {
    await this.operation;
  }

  /**
   * @param {string} node
   * @param {string} entry
   * @param {string} operation
   * @param {string | undefined} expected
   * @param {boolean} elevated
   * @returns {Promise<string>}
   */
  async execWorkerProcess(node, entry, operation, expected, elevated) {
    const exec = this.options.execFile || execFileAsync;
    try {
      if (elevated) {
        const appleScript = 'on run argv\nset cmd to "/usr/bin/env -i " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " " & quoted form of (item 4 of argv)\ndo shell script cmd with administrator privileges\nend run';
        return (await exec(
          '/usr/bin/osascript',
          ['-e', appleScript, node, entry, operation, expected ?? ''],
          { maxBuffer: 65536 },
        )).stdout;
      }
      const env = sanitizeWorkerEnv(process.env);
      return (await exec(
        node,
        [entry, operation, ...(expected === undefined ? [] : [expected])],
        { timeout: 30000, maxBuffer: 65536, windowsHide: true, env },
      )).stdout;
    } catch (error) {
      if (elevated && isRecord(error) && typeof error.stderr === 'string' && /\(-128\)\s*$/u.test(error.stderr)) {
        throw new CommandWorkerError('ECANCELED', 'Command authorization was cancelled.');
      }
      if (isRecord(error) && typeof error.stdout === 'string' && error.stdout.trim().startsWith('{')) {
        return error.stdout;
      }
      throw new CommandWorkerError('EIO', 'Command-manager process failed.');
    }
  }

  /**
   * @param {string} operation
   * @param {string} [expected]
   * @param {boolean} [elevated]
   * @returns {Promise<CommandState>}
   */
  async worker(operation, expected, elevated = false) {
    const platform = this.platform;
    const node = this.options.resolveNode
      ? this.options.resolveNode(this.options.resources, platform)
      : resolveWorkerNode(this.options.resources, platform);
    const entry = this.options.resolveEntry
      ? this.options.resolveEntry(this.options.resources)
      : join(this.options.resources, 'runtime', 'cli', 'command-manager.js');
    const stdout = await this.execWorkerProcess(node, entry, operation, expected, elevated);
    /** @type {unknown} */
    const response = JSON.parse(stdout.trim());
    if (!isRecord(response) || typeof response.ok !== 'boolean') {
      throw new Error('Invalid command-manager response.');
    }
    if (!response.ok) {
      const code = typeof response.code === 'string' ? response.code : 'EIO';
      if (!elevated && platform === 'darwin' && operation !== 'inspect' && ['EACCES', 'EPERM'].includes(code)) {
        return this.worker(operation, expected, true);
      }
      throw new CommandWorkerError(
        code,
        typeof response.message === 'string' ? response.message : 'Command management failed.',
      );
    }
    return parseState(response.state, platform);
  }

  /** @returns {Promise<CommandState>} */
  async inspect() {
    const state = await this.worker('inspect');
    if (this.platform !== 'darwin') return state;
    try {
      const probed = await probeShellCommand({
        execFile: this.options.execFile,
        userInfo: this.options.userInfo,
      });
      return { ...state, ...probed };
    } catch {
      // A custom login shell can fail or wait for interaction; its output is not a diagnostic.
      return { ...state, selectionUnknown: true };
    }
  }

  /**
   * @param {Record<string, string>} messages
   * @param {string} message
   */
  async showInfoNotice(messages, message) {
    await this.options.show({
      type: 'info',
      title: messages.cliCommandTitle,
      message,
      buttons: [messages.cliCommandClose],
      defaultId: 0,
      cancelId: 0,
    });
  }

  /**
   * @param {CommandState} state
   * @param {Record<string, string>} messages
   * @returns {Promise<boolean>}
   */
  async confirmSwitch(state, messages) {
    const ownsSelection = state.managed
      && (state.activeCommand === undefined || sameCommand(state.activeCommand, state.destination, this.platform));
    const needsSwitch = state.selectionUnknown
      || (!ownsSelection && (state.occupied || state.activeCommand !== undefined));
    if (!needsSwitch) return true;
    const confirmation = await this.options.show({
      type: 'warning',
      title: messages.cliCommandTitle,
      message: messages.cliCommandSwitch,
      detail: `${state.selectionUnknown
        ? messages.cliCommandSelectionUnknown
        : format(messages.cliCommandSelected, state.activeCommand ?? state.destination)}\n\n${messages.cliCommandPreserve}`,
      buttons: [messages.cliCommandContinue, messages.cancel],
      defaultId: 1,
      cancelId: 1,
    });
    return confirmation.response === 0 && !this.options.isQuitting();
  }

  /**
   * @param {'install' | 'remove'} operation
   * @param {CommandState} previous
   * @param {CommandState} result
   * @param {CommandState} current
   * @param {Record<string, string>} messages
   */
  async showOutcome(operation, previous, result, current, messages) {
    const shadowed = current.activeCommand !== undefined
      && !sameCommand(current.activeCommand, current.destination, this.platform);
    const primaryDetail = operation === 'install'
      ? messages.cliCommandNewTerminal
      : (previous.backup !== undefined && previous.managed
        ? messages.cliCommandPreviousRestored
        : messages.cliCommandOtherKept);
    const detail = [
      primaryDetail,
      ...(shadowed && operation === 'install' && current.activeCommand !== undefined
        ? [format(messages.cliCommandSelected, current.activeCommand), messages.cliCommandShadowed]
        : []),
      ...(current.selectionUnknown && operation === 'install' ? [messages.cliCommandSelectionUnknown] : []),
      ...(result.preservedBackup === undefined
        ? []
        : [format(messages.cliCommandBackupKept, result.preservedBackup)]),
    ].join('\n\n');
    await this.options.show({
      type: shadowed && operation === 'install' ? 'warning' : 'info',
      title: messages.cliCommandTitle,
      message: operation === 'remove' ? messages.cliCommandRemoved : messages.cliCommandInstalled,
      detail,
      buttons: [messages.cliCommandClose],
      defaultId: 0,
      cancelId: 0,
    });
  }

  /**
   * @param {unknown} error
   * @param {Record<string, string>} messages
   */
  async showError(error, messages) {
    if (this.options.isQuitting()) return;
    const code = error instanceof CommandWorkerError ? error.code : 'EIO';
    if (code === 'ECANCELED') return;
    const message = code === 'ESTALE'
      ? messages.cliCommandChanged
      : code === 'EOWNERSHIP'
        ? messages.cliCommandOwnershipError
        : messages.cliCommandFailed;
    await this.options.show({
      type: 'error',
      title: messages.cliCommandTitle,
      message,
      technicalDetails: error instanceof Error ? error.message : '',
      buttons: [messages.cliCommandClose],
      defaultId: 0,
      cancelId: 0,
    });
  }

  async run() {
    const messages = this.options.messages();
    if (!this.options.isPackaged || !this.options.isInstalledLocation()) {
      await this.showInfoNotice(messages, messages.cliCommandInstallApp);
      return;
    }
    if (this.options.isInstalling()) {
      await this.showInfoNotice(messages, messages.cliCommandUpdating);
      return;
    }
    try {
      const state = await this.inspect();
      const choice = await this.options.show(presentCommandManagement(state, messages, this.platform));
      if (this.options.isQuitting()) return;
      /** @type {'install' | 'remove' | undefined} */
      const operation = state.managed
        ? (choice.response === 1 ? 'install' : choice.response === 2 ? 'remove' : undefined)
        : (choice.response === 0 ? 'install' : undefined);
      if (operation === undefined) return;
      if (operation === 'install' && !(await this.confirmSwitch(state, messages))) return;
      const result = await this.worker(operation, state.fingerprint);
      if (this.options.isQuitting()) return;
      const current = await this.inspect();
      await this.showOutcome(operation, state, result, current, messages);
    } catch (error) {
      await this.showError(error, messages);
    }
  }
}

/**
 * Wire DesktopCommandManager onto shell state and return menu/tray props.
 * @param {{
 *   app: any,
 *   state: import('./app-shell-state').ShellState,
 *   loadConfig: () => Record<string, any>,
 *   confirmDialog?: (parentWindow: any, options: Record<string, any>) => Promise<any>,
 *   firstVisibleWindow?: () => any,
 *   presentNativeMessageBox?: (options: Record<string, any>) => Promise<any>,
 *   ignoreFailure: (promise: any) => void,
 * }} deps
 */
function installDesktopCommandManager({
  app,
  state,
  loadConfig,
  confirmDialog,
  firstVisibleWindow,
  presentNativeMessageBox,
  ignoreFailure,
}) {
  const { resolveDesktopLocale } = require('./desktop-locale');
  const currentDesktopMessages = () => resolveDesktopLocale(loadConfig().locale === 'en' ? 'en' : 'zh').messages;
  const supportsCliCommand = process.platform === 'darwin' || process.platform === 'win32';
  const commandManager = new DesktopCommandManager({
    resources: process.resourcesPath,
    isPackaged: app.isPackaged,
    isInstalledLocation: () => process.platform !== 'darwin'
      || (typeof app.isInApplicationsFolder === 'function' ? app.isInApplicationsFolder() : true),
    isInstalling: () => state.updateCenter?.snapshot?.()?.phase === 'installing' || Boolean(state.updateInstalling),
    isQuitting: () => Boolean(state.quitting || state.stoppingForQuit),
    messages: currentDesktopMessages,
    show: (options) => {
      if (typeof confirmDialog === 'function') {
        return confirmDialog(firstVisibleWindow, options);
      }
      if (typeof presentNativeMessageBox === 'function') {
        return presentNativeMessageBox(options);
      }
      return Promise.resolve({ response: 0 });
    },
  });
  state.commandManager = commandManager;
  const menuCommandProps = () => (supportsCliCommand ? {
    onManageCommand: () => ignoreFailure(commandManager.show()),
    manageCommandLabel: currentDesktopMessages().cliCommandMenu,
  } : {});
  const trayCommandProps = supportsCliCommand ? {
    onManageCommand: () => ignoreFailure(commandManager.show()),
    manageCommandLabel: () => currentDesktopMessages().cliCommandMenu,
  } : {};
  return { commandManager, menuCommandProps, trayCommandProps };
}

module.exports = {
  DesktopCommandManager,
  installDesktopCommandManager,
  presentCommandManagement,
  probeShellCommand,
  sanitizeWorkerEnv,
};
