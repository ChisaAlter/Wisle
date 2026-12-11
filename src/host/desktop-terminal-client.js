'use strict';

/**
 * Read-only HTTP client and result renderers for desktop_terminal_list and
 * desktop_terminal_read. Strictly read-only: never writes bytes to a user PTY.
 */

const READ_TIMEOUT_MS = 10_000;

/**
 * @param {string | URL} url
 * @param {string} token
 * @param {{ method?: string, pathname: string, body?: unknown, fetchImpl?: typeof fetch }} req
 */
async function callDesktopTerminalEndpoint(url, token, { method = 'GET', pathname, body, fetchImpl = fetch }) {
  const endpoint = new URL(pathname, url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const init = {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    };
    const response = await fetchImpl(endpoint, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok === false) {
      return {
        ok: false,
        error: String(data?.error || `HTTP ${response.status}`),
      };
    }
    return data;
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error || 'request failed'),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * List active authorized desktop terminals (read-only).
 * @param {{ url: string, token: string }} control
 * @param {typeof fetch} [fetchImpl]
 */
async function executeDesktopTerminalList(control, fetchImpl = fetch) {
  const result = await callDesktopTerminalEndpoint(control.url, control.token, {
    method: 'GET',
    pathname: '/desktop/terminal/list',
    fetchImpl,
  });
  if (!result || result.ok === false) {
    return { ok: false, sessions: [], error: String(result?.error || 'failed to list terminals') };
  }
  return {
    ok: true,
    sessions: Array.isArray(result.sessions) ? result.sessions : [],
    error: '',
  };
}

/**
 * @param {string} id
 * @param {string} error
 */
function readTerminalError(id, error) {
  return {
    ok: false,
    id,
    cwd: '',
    hasShellIntegration: false,
    activeCommand: null,
    commands: [],
    outputTail: '',
    error,
  };
}

/**
 * @param {string} id
 * @param {{ maxLines?: unknown, maxCommands?: unknown, commandId?: unknown }} args
 */
function buildTerminalReadPayload(id, args) {
  /** @type {{ id: string, maxLines?: unknown, maxCommands?: unknown, commandId?: string }} */
  const body = { id };
  if (args?.maxLines !== undefined) body.maxLines = args.maxLines;
  if (args?.maxCommands !== undefined) body.maxCommands = args.maxCommands;
  const cmdId = typeof args?.commandId === 'string' ? args.commandId.trim() : '';
  if (cmdId) body.commandId = cmdId;
  return body;
}

/**
 * Read recent command blocks and redacted output tail from an active desktop terminal (read-only).
 * @param {{ url: string, token: string }} control
 * @param {{ id?: unknown, maxLines?: unknown, maxCommands?: unknown, commandId?: unknown }} args
 * @param {typeof fetch} [fetchImpl]
 */
async function executeDesktopTerminalRead(control, args = {}, fetchImpl = fetch) {
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (!id) return readTerminalError('', 'missing terminal id');
  const result = await callDesktopTerminalEndpoint(control.url, control.token, {
    method: 'POST',
    pathname: '/desktop/terminal/read',
    body: buildTerminalReadPayload(id, args),
    fetchImpl,
  });
  if (!result || result.ok === false) {
    return readTerminalError(id, String(result?.error || 'failed to read terminal'));
  }
  return {
    ok: true,
    id: String(result.id || id),
    cwd: String(result.cwd || ''),
    hasShellIntegration: Boolean(result.hasShellIntegration),
    activeCommand: result.activeCommand ?? null,
    commands: Array.isArray(result.commands) ? result.commands : [],
    outputTail: String(result.outputTail || ''),
    error: '',
  };
}

/**
 * Render `desktop_terminal_list` result for the model.
 * @param {{ ok: boolean, sessions: any[], error?: string }} value
 * @returns {string}
 */
function renderTerminalList(value) {
  if (!value?.ok) {
    return `Failed to list desktop terminals: ${value?.error || 'unknown error'}`;
  }
  const sessions = Array.isArray(value.sessions) ? value.sessions : [];
  if (sessions.length === 0) {
    return 'No active desktop terminal sessions.';
  }
  return sessions.map((session, index) => {
    const label = `Terminal ${index + 1} (${session.id})`;
    const status = session.activeCommand
      ? `running: ${session.activeCommand.command || '(command)'}`
      : session.latestCommand
        ? `last: ${session.latestCommand.command || '(command)'} (exit ${session.latestCommand.exitCode})`
        : session.hasShellIntegration
          ? 'idle'
          : 'raw stream (no OSC 133)';
    return `- ${label} · cwd: ${session.cwd} · ${status}`;
  }).join('\n');
}

/**
 * Render `desktop_terminal_read` result for the model.
 * @param {{ ok: boolean, id: string, cwd: string, hasShellIntegration: boolean, activeCommand: any, commands: any[], outputTail: string, error?: string }} value
 * @returns {string}
 */
function renderTerminalRead(value) {
  if (!value?.ok) {
    return `Failed to read desktop terminal: ${value?.error || 'unknown error'}`;
  }
  const parts = [`Terminal ${value.id} (cwd: ${value.cwd})`];
  if (value.activeCommand) {
    parts.push(`Active command: ${value.activeCommand.command || '(running)'}`);
    if (value.activeCommand.outputTail) {
      parts.push(`\`\`\`terminal\n${value.activeCommand.outputTail}\n\`\`\``);
    }
  }
  if (Array.isArray(value.commands) && value.commands.length > 0) {
    for (const cmd of value.commands) {
      parts.push(`Command: ${cmd.command || '(command)'} (exit ${cmd.exitCode}, cwd: ${cmd.cwd})`);
      if (cmd.outputTail) {
        parts.push(`\`\`\`terminal\n${cmd.outputTail}\n\`\`\``);
      }
    }
  } else if (value.outputTail) {
    parts.push(`Recent output tail:\n\`\`\`terminal\n${value.outputTail}\n\`\`\``);
  } else {
    parts.push('(no terminal output recorded yet)');
  }
  return parts.join('\n\n');
}

module.exports = {
  executeDesktopTerminalList,
  executeDesktopTerminalRead,
  renderTerminalList,
  renderTerminalRead,
};
