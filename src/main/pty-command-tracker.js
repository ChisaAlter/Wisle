'use strict';

const { randomUUID } = require('node:crypto');
const {
  MAX_COMMAND_HISTORY,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_RAW_TAIL_BYTES,
  stripAnsi,
  capUtf8Tail,
  createOsc133Parser,
} = require('./pty-shell-integration');

/**
 * @param {string} text
 * @param {number} maxLines
 */
function tailLines(text, maxLines) {
  const cleaned = String(text ?? '').replace(/\n+$/, '');
  if (!cleaned) return '';
  const lines = cleaned.split('\n');
  if (lines.length <= maxLines) return cleaned;
  return lines.slice(-maxLines).join('\n');
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function clampInt(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.trunc(parsed))) : fallback;
}

/**
 * Manages per-PTY OSC 133 command block tracking, bounded ring buffers,
 * fallback raw scrollback tails, and read-only session inspection.
 * @param {{
 *   asCwd: (cwd: unknown) => string | null,
 *   publish: (channel: string, payload: unknown) => void,
 *   sessions: Map<string, unknown>,
 *   options?: { maxCommandHistory?: number, maxCommandOutputBytes?: number, maxRawTailBytes?: number },
 * }} deps
 */
function createPtyCommandStore({ asCwd, publish, sessions, options = {} }) {
  /** @type {Map<string, any>} */
  const sessionMeta = new Map();
  const maxCommandHistory = Number.isFinite(options.maxCommandHistory) && /** @type {number} */ (options.maxCommandHistory) > 0
    ? Math.trunc(/** @type {number} */ (options.maxCommandHistory))
    : MAX_COMMAND_HISTORY;
  const maxCommandOutputBytes = Number.isFinite(options.maxCommandOutputBytes) && /** @type {number} */ (options.maxCommandOutputBytes) > 0
    ? Math.trunc(/** @type {number} */ (options.maxCommandOutputBytes))
    : MAX_COMMAND_OUTPUT_BYTES;
  const maxRawTailBytes = Number.isFinite(options.maxRawTailBytes) && /** @type {number} */ (options.maxRawTailBytes) > 0
    ? Math.trunc(/** @type {number} */ (options.maxRawTailBytes))
    : MAX_RAW_TAIL_BYTES;

  /**
   * @param {string} id
   * @param {string} cwd
   * @param {{ cols: number, rows: number }} dimensions
   */
  function register(id, cwd, dimensions) {
    /** @type {any} */
    const meta = {
      id,
      cwd,
      cols: dimensions.cols,
      rows: dimensions.rows,
      createdAt: Date.now(),
      hasShellIntegration: false,
      commands: [],
      activeCommand: null,
      rawTail: '',
      parser: null,
    };

    meta.parser = createOsc133Parser({
      onPromptStart() {
        meta.hasShellIntegration = true;
      },
      onCwdChange(nextCwd) {
        meta.hasShellIntegration = true;
        const authorized = asCwd(nextCwd);
        if (authorized) meta.cwd = authorized;
      },
      onCommandStart({ command }) {
        meta.hasShellIntegration = true;
        const startedAt = Date.now();
        const commandId = randomUUID();
        meta.activeCommand = {
          id: commandId,
          command: String(command ?? '').trim(),
          cwd: meta.cwd,
          startedAt,
          outputTail: '',
        };
        publish('shell:pty-command', {
          id,
          commandId,
          phase: 'start',
          command: meta.activeCommand.command,
          cwd: meta.activeCommand.cwd,
          startedAt,
          outputTail: '',
        });
      },
      onCommandOutput(chunk) {
        if (!meta.activeCommand) return;
        meta.activeCommand.outputTail = capUtf8Tail(
          meta.activeCommand.outputTail + chunk,
          maxCommandOutputBytes,
        );
      },
      onCommandEnd({ exitCode }) {
        meta.hasShellIntegration = true;
        const endedAt = Date.now();
        const active = meta.activeCommand ?? {
          id: randomUUID(),
          command: '',
          cwd: meta.cwd,
          startedAt: endedAt,
          outputTail: '',
        };
        meta.activeCommand = null;
        const record = {
          id: active.id,
          command: active.command,
          cwd: active.cwd,
          startedAt: active.startedAt,
          endedAt,
          exitCode: Number.isFinite(exitCode) ? exitCode : 0,
          outputTail: capUtf8Tail(stripAnsi(active.outputTail).trim(), maxCommandOutputBytes),
        };
        meta.commands.push(record);
        if (meta.commands.length > maxCommandHistory) {
          meta.commands.splice(0, meta.commands.length - maxCommandHistory);
        }
        publish('shell:pty-command', {
          id,
          commandId: record.id,
          phase: 'end',
          command: record.command,
          cwd: record.cwd,
          startedAt: record.startedAt,
          endedAt: record.endedAt,
          exitCode: record.exitCode,
          outputTail: record.outputTail,
        });
      },
    });

    sessionMeta.set(id, meta);
    return meta;
  }

  /**
   * @param {string} id
   * @param {unknown} data
   */
  function observeData(id, data) {
    const meta = sessionMeta.get(id);
    if (!meta) return;
    const text = String(data ?? '');
    if (text.length === 0) return;
    meta.rawTail = capUtf8Tail(meta.rawTail + text, maxRawTailBytes);
    meta.parser.feed(text);
  }

  /**
   * @param {string} id
   * @param {number} cols
   * @param {number} rows
   */
  function resize(id, cols, rows) {
    const meta = sessionMeta.get(id);
    if (!meta) return;
    meta.cols = cols;
    meta.rows = rows;
  }

  /** @param {string} id */
  function remove(id) {
    sessionMeta.delete(id);
  }

  function clear() {
    sessionMeta.clear();
  }

  function listSessions() {
    const list = [];
    for (const id of sessions.keys()) {
      const meta = sessionMeta.get(id);
      if (!meta) continue;
      const authorizedCwd = asCwd(meta.cwd);
      if (!authorizedCwd) continue;
      const latest = meta.commands.at(-1) ?? null;
      list.push({
        id: meta.id,
        cwd: authorizedCwd,
        cols: meta.cols,
        rows: meta.rows,
        createdAt: meta.createdAt,
        hasShellIntegration: meta.hasShellIntegration,
        commandCount: meta.commands.length,
        activeCommand: meta.activeCommand
          ? {
              id: meta.activeCommand.id,
              command: meta.activeCommand.command,
              cwd: meta.activeCommand.cwd,
              startedAt: meta.activeCommand.startedAt,
            }
          : null,
        latestCommand: latest
          ? {
              id: latest.id,
              command: latest.command,
              cwd: latest.cwd,
              exitCode: latest.exitCode,
              startedAt: latest.startedAt,
              endedAt: latest.endedAt,
            }
          : null,
      });
    }
    return list;
  }

  /**
   * @param {unknown} id
   * @param {{ maxLines?: unknown, maxCommands?: unknown, commandId?: unknown }} [readOptions]
   */
  function readSession(id, readOptions = {}) {
    const meta = typeof id === 'string' && id.trim() && sessions.has(id) ? sessionMeta.get(id) : null;
    if (!meta) {
      return { ok: false, status: 404, error: 'terminal session not found' };
    }
    const authorizedCwd = asCwd(meta.cwd);
    if (!authorizedCwd) {
      return { ok: false, status: 403, error: 'terminal cwd is not authorized' };
    }
    const maxLines = clampInt(readOptions?.maxLines, 100, 1, 500);
    const maxCommands = clampInt(readOptions?.maxCommands, 10, 1, maxCommandHistory);
    const requestedCommandId = typeof readOptions?.commandId === 'string' ? readOptions.commandId.trim() : '';
    const selectedCommands = requestedCommandId
      ? meta.commands.filter((/** @type {any} */ cmd) => cmd.id === requestedCommandId)
      : meta.commands.slice(-maxCommands);

    return {
      ok: true,
      id: meta.id,
      cwd: authorizedCwd,
      cols: meta.cols,
      rows: meta.rows,
      hasShellIntegration: meta.hasShellIntegration,
      activeCommand: meta.activeCommand
        ? {
            id: meta.activeCommand.id,
            command: meta.activeCommand.command,
            cwd: meta.activeCommand.cwd,
            startedAt: meta.activeCommand.startedAt,
            outputTail: tailLines(stripAnsi(meta.activeCommand.outputTail), maxLines),
          }
        : null,
      commands: selectedCommands.map((/** @type {any} */ cmd) => ({
        id: cmd.id,
        command: cmd.command,
        cwd: cmd.cwd,
        startedAt: cmd.startedAt,
        endedAt: cmd.endedAt,
        exitCode: cmd.exitCode,
        outputTail: tailLines(cmd.outputTail, maxLines),
      })),
      outputTail: tailLines(stripAnsi(meta.rawTail), maxLines),
    };
  }

  return { register, observeData, resize, remove, clear, listSessions, readSession };
}

module.exports = { createPtyCommandStore };
