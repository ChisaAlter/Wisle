'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');

const BINARY_PREFIX_BYTES = 8192;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function defaultDshRemoteDir() {
  try {
    const { projectRoot } = require('./paths');
    return path.join(projectRoot(), 'vendor', 'dsh-remote');
  } catch {
    return path.join(__dirname, '..', '..', 'vendor', 'dsh-remote');
  }
}

function defaultRemoteWorkspacesRoot() {
  const desktopHome = tryGetDesktopDshHome();
  if (desktopHome) return path.join(desktopHome, 'remote-workspaces');
  const envHome = process.env.DSH_HOME;
  if (typeof envHome === 'string' && envHome.trim()) {
    return path.join(path.resolve(envHome.trim()), 'remote-workspaces');
  }
  return path.join(os.homedir(), '.dsh', 'remote-workspaces');
}

function normPath(p) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '') || '';
}

function isPathUnderRoot(candidate, root) {
  if (!candidate || !root) return false;
  const c = normPath(candidate);
  const r = normPath(root);
  if (!c || !r) return false;
  if (process.platform === 'win32') {
    const cl = c.toLowerCase();
    const rl = r.toLowerCase();
    return cl === rl || cl.startsWith(`${rl}\\`) || cl.startsWith(`${rl}/`);
  }
  return c === r || c.startsWith(`${r}${path.sep}`) || c.startsWith(`${r}/`);
}

/** Single-quote one POSIX shell argument verbatim. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

const NON_INTERACTIVE_GIT_ENV = [
  'GIT_TERMINAL_PROMPT=0',
  "GIT_ASKPASS=''",
  'GCM_INTERACTIVE=never',
  "SSH_ASKPASS=''",
  'SSH_ASKPASS_REQUIRE=never',
  'LC_ALL=C',
].join(' ');

/**
 * Build a strictly quoted, non-interactive POSIX command line for running git
 * on a remote SSH host inside `remoteCwd`.
 * @param {string} remoteCwd
 * @param {string[]} args
 * @returns {string}
 */
function buildRemoteGitCommand(remoteCwd, args) {
  const quotedArgs = (Array.isArray(args) ? args : []).map((arg) => shellQuote(String(arg)));
  return `cd ${shellQuote(remoteCwd)} && ${NON_INTERACTIVE_GIT_ENV} git -c core.quotepath=false ${quotedArgs.join(' ')}`;
}

let cachedModsPromise = null;
async function loadDshRemoteModules(dshRemoteDir = defaultDshRemoteDir()) {
  if (dshRemoteDir === defaultDshRemoteDir() && cachedModsPromise) {
    return cachedModsPromise;
  }
  const load = async () => {
    const lib = (file) => pathToFileURL(path.join(dshRemoteDir, 'lib', file)).href;
    const [binding, pool, forwards, registry, credential, paths] = await Promise.all([
      import(lib('binding.js')),
      import(lib('pool.js')),
      import(lib('forwards.js')),
      import(lib('registry.js')),
      import(lib('credential.js')),
      import(lib('paths.js')),
    ]);
    return { binding, pool, forwards, registry, credential, paths };
  };
  if (dshRemoteDir === defaultDshRemoteDir()) {
    cachedModsPromise = load().catch((err) => {
      cachedModsPromise = null;
      throw err;
    });
    return cachedModsPromise;
  }
  return load();
}

/**
 * Parse a loopback HTTP(S) URL and extract target host/port for forwarding.
 * @param {string} rawUrl
 * @returns {{ parsed: URL, targetHost: string, targetPort: number } | null}
 */
function parseLoopbackForwardTarget(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname !== 'localhost'
      && hostname !== '127.0.0.1'
      && hostname !== '[::1]'
      && hostname !== '::1'
      && hostname !== '0.0.0.0'
    ) {
      return null;
    }
    const portNum = parsed.port
      ? Number(parsed.port)
      : (parsed.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    const targetHost = (hostname === '[::1]' || hostname === '::1') ? '::1' : '127.0.0.1';
    return { parsed, targetHost, targetPort: portNum };
  } catch {
    return null;
  }
}

/**
 * Rewrite a loopback URL to point at the local forwarded loopback port,
 * preserving protocol, pathname, search, and hash.
 * @param {URL} parsed
 * @param {number} localPort
 * @returns {string}
 */
function rewriteForwardedUrl(parsed, localPort) {
  const next = new URL(parsed.href);
  next.hostname = '127.0.0.1';
  next.port = String(localPort);
  return next.href;
}

/**
 * Create a unified SSH bridge instance (production singleton or test-injected).
 * @param {{
 *   remoteWorkspacesRoot?: () => string,
 *   dshRemoteDir?: string,
 *   modules?: Record<string, any>,
 *   Client?: any,
 *   getSecret?: Function,
 * }} [deps]
 */
function createSshBridge(deps = {}) {
  const getRoot = typeof deps.remoteWorkspacesRoot === 'function'
    ? deps.remoteWorkspacesRoot
    : defaultRemoteWorkspacesRoot;
  const dshRemoteDir = deps.dshRemoteDir || defaultDshRemoteDir();
  /** @type {Map<string, { pool: any, forwards: any, machine: { host: string, port: number, username: string } }>} */
  const machineEntries = new Map();
  /** @type {Map<string, { forwards: any, key: string, host: string, username: string }>} */
  const forwardOwners = new Map();

  async function mods() {
    if (deps.modules) return deps.modules;
    return loadDshRemoteModules(dshRemoteDir);
  }

  /**
   * Resolve a local workspace path against `$DSH_HOME/remote-workspaces`.
   * Fast-paths to `null` for any local path outside the mirror root so local
   * workspace startup latency is completely unaffected.
   * @param {string} cwd
   * @returns {Promise<{ mirrorDir: string, remotePath: string, remoteCwd: string, machine: { host: string, port: number, username: string } } | null>}
   */
  async function resolveWorkspace(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    const root = getRoot();
    if (!root || !isPathUnderRoot(cwd, root)) return null;
    if (!fs.existsSync(root)) return null;
    const { binding, paths } = await mods();
    const resolved = binding.resolveMirror(cwd, root);
    if (!resolved || !resolved.mirrorDir || !resolved.machine || !resolved.machine.host) {
      return null;
    }
    const rel = path.relative(resolved.mirrorDir, path.resolve(cwd)).replaceAll('\\', '/');
    const remotePath = resolved.remotePath || '/';
    const remoteCwd = rel && rel !== '.' && !rel.startsWith('..')
      ? paths.joinRemotePath(remotePath, rel)
      : remotePath;
    return {
      mirrorDir: resolved.mirrorDir,
      remotePath,
      remoteCwd,
      machine: {
        host: resolved.machine.host,
        port: Number(resolved.machine.port) || 22,
        username: resolved.machine.username || '',
      },
    };
  }

  /**
   * Look up or lazily create the identity-pinned SshPool + ephemeral ForwardManager
   * for a mirror's machine. Never consults global active-machine state.
   * @param {{ host: string, port: number, username: string }} target
   */
  async function getMachineEntry(target) {
    const m = await mods();
    const key = m.binding.poolKey(target);
    const root = getRoot();
    const machinesFile = path.join(root, 'machines.json');
    const knownHostsFile = path.join(root, 'known_hosts.json');
    const secretsDir = path.join(root, '.secrets');
    const readSecret = deps.getSecret || m.credential.getSecret;

    const findRecord = () => {
      const store = m.registry.loadMachines(machinesFile);
      return (store.list || []).find((entry) => (
        entry.host === target.host
        && (Number(entry.port) || 22) === (Number(target.port) || 22)
        && (entry.username || '') === (target.username || '')
      )) || null;
    };

    const resolveSecret = async (rec, plainValue, secretKey) => {
      if (plainValue) return plainValue;
      if (rec && rec.id && rec.credentialBackend && rec.credentialBackend !== 'plain') {
        const val = await readSecret(secretKey, secretsDir);
        if (val) return val;
      }
      return '';
    };

    const rec = findRecord();
    const existing = machineEntries.get(key);
    if (existing) {
      if (rec) {
        existing.pool.config.password = rec.password || '';
        existing.pool.config.privateKeyPath = rec.privateKeyPath || '';
        existing.pool.config.passphrase = rec.passphrase || '';
        existing.pool.config.useAgent = !!rec.useAgent;
        existing.pool.config.keyboardInteractive = !!rec.keyboardInteractive;
        existing.pool.config.proxy = rec.proxy || undefined;
        if (rec.hostKeyMode) existing.pool.config.hostKeyMode = rec.hostKeyMode;
      }
      return existing;
    }

    const poolConfig = {
      host: target.host,
      port: Number(target.port) || 22,
      username: target.username || (rec && rec.username) || 'root',
      password: (rec && rec.password) || '',
      privateKeyPath: (rec && rec.privateKeyPath) || '',
      passphrase: (rec && rec.passphrase) || '',
      useAgent: rec ? !!rec.useAgent : false,
      keyboardInteractive: rec ? !!rec.keyboardInteractive : false,
      proxy: (rec && rec.proxy) || undefined,
      hostKeyMode: (rec && rec.hostKeyMode) || 'accept-new',
      shell: (rec && rec.shell) || '',
      connectTimeoutMs: 15_000,
      commandTimeoutMs: DEFAULT_GIT_TIMEOUT_MS,
      maxOutputChars: DEFAULT_GIT_MAX_OUTPUT_BYTES,
      workspace: '',
    };

    const pool = new m.pool.SshPool(poolConfig, {
      knownHostsFile,
      Client: deps.Client || null,
    });
    pool.passwordResolver = async () => {
      const current = findRecord();
      return resolveSecret(current, current && current.password, m.registry.passwordSecretId(current));
    };
    pool.passphraseResolver = async () => {
      const current = findRecord();
      return resolveSecret(current, current && current.passphrase, m.registry.passphraseSecretId(current));
    };
    pool.proxyPasswordResolver = async () => {
      const current = findRecord();
      return resolveSecret(
        current,
        current && current.proxy && current.proxy.password,
        m.registry.proxyPasswordSecretId(current),
      );
    };

    // File is explicitly null: ephemeral tunnels must NEVER touch forwards.json.
    const forwards = new m.forwards.ForwardManager(pool, { file: null });
    pool.onReady = (client) => {
      try { forwards.attach(client); } catch { /* ignore */ }
    };
    pool.onCloseHook = () => {
      try { forwards.detach(); } catch { /* ignore */ }
      for (const [fid, owner] of [...forwardOwners.entries()]) {
        if (owner.key === key) forwardOwners.delete(fid);
      }
    };

    const entry = {
      pool,
      forwards,
      machine: {
        host: poolConfig.host,
        port: poolConfig.port,
        username: poolConfig.username,
      },
    };
    machineEntries.set(key, entry);
    return entry;
  }

  /**
   * Spawn an interactive remote SSH shell bound to the mirror's machine & remoteCwd.
   * @param {{ machine: { host: string, port: number, username: string }, remoteCwd: string }} binding
   * @param {{ cols?: number, rows?: number, onData: (data: string) => void, onExit: (code: number) => void }} opts
   */
  async function spawnShell(binding, opts) {
    const { pool } = await getMachineEntry(binding.machine);
    const handle = await pool.shell({
      cols: opts.cols,
      rows: opts.rows,
      term: 'xterm-256color',
      cwd: binding.remoteCwd,
    });
    handle.onData(opts.onData);
    handle.onExit(opts.onExit);
    return {
      write(data) { handle.write(data); },
      resize(cols, rows) { handle.resize(cols, rows); },
      pause() { handle.pause(); },
      resume() { handle.resume(); },
      kill() { return handle.kill(); },
    };
  }

  /**
   * Execute a Git command on the remote host inside `binding.remoteCwd`.
   * @param {{ machine: { host: string, port: number, username: string }, remoteCwd: string }} binding
   * @param {string[]} args
   * @param {{ timeoutMs?: number, maxBytes?: number, stdin?: string | Buffer, onLine?: (line: string) => void }} [limits]
   */
  async function execGit(binding, args, limits = {}) {
    const timeoutMs = limits.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    const maxBytes = limits.maxBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES;
    const { pool } = await getMachineEntry(binding.machine);
    const command = buildRemoteGitCommand(binding.remoteCwd, args);
    const execOpts = { timeoutMs };
    if (limits.stdin !== undefined) execOpts.stdin = limits.stdin;
    let res;
    try {
      res = await pool.exec(command, execOpts);
    } catch (error) {
      return {
        code: -1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        missing: false,
        timedOut: false,
        truncated: false,
      };
    }
    const timedOut = res.signal === 'TIMEOUT';
    let stdout = String(res.stdout || '');
    let stderr = String(res.stderr || '');
    let truncated = false;
    if (Buffer.byteLength(stdout, 'utf8') > maxBytes) {
      stdout = Buffer.from(stdout, 'utf8').subarray(0, maxBytes).toString('utf8');
      truncated = true;
    }
    if (Buffer.byteLength(stderr, 'utf8') > maxBytes) {
      stderr = Buffer.from(stderr, 'utf8').subarray(0, maxBytes).toString('utf8');
      truncated = true;
    }
    if (typeof limits.onLine === 'function') {
      const combined = `${stdout}\n${stderr}`;
      for (const line of combined.split(/\r?\n/)) {
        const clean = line.replace(/\u001B\[[0-9;]*[A-Za-z]/g, '').trim();
        if (clean) limits.onLine(clean);
      }
    }
    const code = typeof res.code === 'number' ? res.code : (timedOut ? -1 : 1);
    const missing = code === 127 && /git.*not found|command not found/i.test(stderr);
    return {
      code,
      stdout,
      stderr: timedOut ? 'git command timed out' : stderr,
      missing,
      timedOut,
      truncated,
    };
  }

  /**
   * Read a remote untracked file safely over SFTP (rejecting symlinks and directories,
   * checking size and binary NUL bytes).
   * @param {{ machine: { host: string, port: number, username: string }, remoteCwd: string }} binding
   * @param {string} relPath
   * @param {number} maxBytes
   */
  async function readRemoteFile(binding, relPath, maxBytes) {
    const { paths } = await mods();
    const { pool } = await getMachineEntry(binding.machine);
    const remoteFile = paths.joinRemotePath(binding.remoteCwd, relPath);
    try {
      const sftp = await pool.sftp();
      const stat = await sftp.lstat(remoteFile);
      if (!stat) return null;
      const isSymlink = typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink();
      const isFile = typeof stat.isFile === 'function' ? stat.isFile() : !isSymlink;
      if (isSymlink || !isFile) return null;
      const size = Number(stat.size) || 0;
      if (size > maxBytes) {
        const prefix = await sftp.readPartial(remoteFile, 0, Math.min(size, BINARY_PREFIX_BYTES));
        const binary = Buffer.isBuffer(prefix) && prefix.includes(0);
        return binary ? { binary: true } : { tooLarge: true };
      }
      const buf = await sftp.readFile(remoteFile);
      const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
      if (buffer.includes(0)) return { binary: true };
      return { buffer };
    } catch {
      return null;
    }
  }

  /**
   * Stat a remote path safely over SFTP without following symlinks.
   * @param {{ machine: { host: string, port: number, username: string }, remoteCwd: string }} binding
   * @param {string} relPath
   */
  async function statRemotePath(binding, relPath) {
    const { paths } = await mods();
    const { pool } = await getMachineEntry(binding.machine);
    const remoteFile = paths.joinRemotePath(binding.remoteCwd, relPath);
    try {
      const sftp = await pool.sftp();
      const stat = await sftp.lstat(remoteFile);
      if (!stat) return null;
      return {
        isDirectory: typeof stat.isDirectory === 'function' ? stat.isDirectory() : false,
        isFile: typeof stat.isFile === 'function' ? stat.isFile() : false,
        isSymbolicLink: typeof stat.isSymbolicLink === 'function' ? stat.isSymbolicLink() : false,
        size: Number(stat.size) || 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * Open (or reuse) an ephemeral local SSH tunnel for a remote loopback URL.
   * @param {{ machine: { host: string, port: number, username: string }, remoteCwd: string }} binding
   * @param {{ url: string, sessionId?: string | null }} input
   */
  async function openEphemeralForward(binding, { url, sessionId = null }) {
    const target = parseLoopbackForwardTarget(url);
    if (!target) {
      return { ok: false, forwarded: false, message: 'URL is not a loopback HTTP(S) address.' };
    }
    const { forwards, machine } = await getMachineEntry(binding.machine);
    const m = await mods();
    const key = m.binding.poolKey(machine);
    const res = await forwards.startEphemeral({
      targetHost: target.targetHost,
      targetPort: target.targetPort,
      sessionId,
    });
    if (!res || !res.ok) {
      return { ok: false, forwarded: false, message: (res && res.error) || 'Failed to open SSH port forward.' };
    }
    const localUrl = rewriteForwardedUrl(target.parsed, res.listenPort);
    forwardOwners.set(res.id, { forwards, key, host: machine.host, username: machine.username });
    return {
      ok: true,
      forwarded: true,
      reused: Boolean(res.reused),
      id: res.id,
      localUrl,
      remoteUrl: target.parsed.href,
      remotePort: target.targetPort,
      localPort: res.listenPort,
      host: machine.host,
      username: machine.username,
      sessionId: res.sessionId,
    };
  }

  /**
   * Stop a single ephemeral tunnel by id.
   * @param {string} id
   */
  function stopEphemeralForward(id) {
    const owner = forwardOwners.get(id);
    if (!owner) return false;
    forwardOwners.delete(id);
    return owner.forwards.stopEphemeral(id);
  }

  /**
   * Stop all ephemeral tunnels owned by a given session id.
   * @param {string} sessionId
   */
  function stopSessionForwards(sessionId) {
    let stopped = 0;
    for (const entry of machineEntries.values()) {
      stopped += entry.forwards.stopEphemeralsForSession(sessionId);
    }
    for (const [fid, owner] of [...forwardOwners.entries()]) {
      if (!owner.forwards.servers.has(fid)) forwardOwners.delete(fid);
    }
    return stopped;
  }

  /**
   * List active ephemeral tunnels across all pools (optionally filtered by sessionId).
   * @param {string | undefined} [sessionId]
   */
  function listEphemeralForwards(sessionId) {
    const out = [];
    for (const entry of machineEntries.values()) {
      for (const item of entry.forwards.listEphemeral(sessionId)) {
        out.push({
          ...item,
          host: entry.machine.host,
          username: entry.machine.username,
        });
      }
    }
    return out;
  }

  /** Close all ephemeral tunnels, SSH shell channels, and SSH pools. */
  function disposeAll() {
    for (const entry of machineEntries.values()) {
      try { entry.forwards.detach(); } catch { /* ignore */ }
      try { entry.pool.close(); } catch { /* ignore */ }
    }
    machineEntries.clear();
    forwardOwners.clear();
  }

  return {
    resolveWorkspace,
    getMachineEntry,
    spawnShell,
    execGit,
    readRemoteFile,
    statRemotePath,
    openEphemeralForward,
    stopEphemeralForward,
    stopSessionForwards,
    listEphemeralForwards,
    disposeAll,
  };
}

let activeBridge = createSshBridge();

function getSshBridge() {
  return activeBridge;
}

/** Test seam: replace the process-wide SSH bridge. */
function setSshBridge(bridge) {
  activeBridge = bridge || createSshBridge();
}

function resetSshBridge() {
  try { activeBridge.disposeAll(); } catch { /* ignore */ }
  activeBridge = createSshBridge();
}

module.exports = {
  createSshBridge,
  getSshBridge,
  setSshBridge,
  resetSshBridge,
  shellQuote,
  buildRemoteGitCommand,
  parseLoopbackForwardTarget,
  rewriteForwardedUrl,
  isPathUnderRoot,
  NON_INTERACTIVE_GIT_ENV,
};
