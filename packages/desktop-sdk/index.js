'use strict';

/**
 * @wisle/desktop-sdk
 *
 * Typed capability-scoped helper for third-party Wisle Desktop plugins.
 * Exposes ONLY the five safe third-party capabilities:
 *   - confirm      (POST /desktop/confirm)
 *   - show-secret  (POST /desktop/show-secret)
 *   - html-preview (POST /desktop/html-preview)
 *   - state-read   (GET  /desktop/state)
 *   - project-read (POST /desktop/project)
 *
 * First-party admin routes (/install, /desktop/plugin, /desktop/config,
 * /desktop/cloud-credentials) are intentionally not exposed and are rejected
 * with HTTP 403 by the desktop host for any third-party token.
 */

const DESKTOP_API_VERSION = '1';

const CAPABILITIES = Object.freeze({
  CONFIRM: 'confirm',
  SHOW_SECRET: 'show-secret',
  HTML_PREVIEW: 'html-preview',
  STATE_READ: 'state-read',
  PROJECT_READ: 'project-read',
});

const SUPPORTED_CAPABILITIES = Object.freeze(Object.values(CAPABILITIES));

class DesktopSdkError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, capability?: string, pluginId?: string, body?: unknown }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = 'DesktopSdkError';
    this.status = meta.status ?? 0;
    this.code = meta.code ?? 'desktop_sdk_error';
    this.capability = meta.capability;
    this.pluginId = meta.pluginId;
    this.body = meta.body;
  }
}

/**
 * Create a scoped desktop capability client for a third-party plugin.
 * @param {{
 *   url?: string,
 *   token?: string,
 *   pluginId?: string,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
function createDesktopClient(options = {}) {
  const baseUrl = String(options.url || process.env.DSH_DESKTOP_INSTALL_URL || '').trim();
  const token = String(options.token || process.env.WISLE_PLUGIN_TOKEN || '').trim();
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (!baseUrl) {
    throw new DesktopSdkError('Missing desktop control URL (options.url or DSH_DESKTOP_INSTALL_URL)', {
      code: 'missing_url',
    });
  }
  if (!token) {
    throw new DesktopSdkError('Missing scoped plugin token (options.token or WISLE_PLUGIN_TOKEN)', {
      code: 'missing_token',
    });
  }
  if (typeof fetchImpl !== 'function') {
    throw new DesktopSdkError('Fetch implementation is unavailable', {
      code: 'missing_fetch',
    });
  }

  /**
   * @param {'GET' | 'POST'} method
   * @param {string} pathname
   * @param {unknown} [body]
   * @param {{ signal?: AbortSignal }} [reqOptions]
   */
  async function request(method, pathname, body, reqOptions = {}) {
    const endpoint = new URL(pathname, baseUrl);
    /** @type {Record<string, string>} */
    const headers = {
      authorization: `Bearer ${token}`,
    };
    /** @type {RequestInit} */
    const init = {
      method,
      headers,
      signal: reqOptions.signal,
    };
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    const response = await fetchImpl(endpoint, init);
    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      throw new DesktopSdkError(
        (parsed && typeof parsed.error === 'string' && parsed.error) || `Desktop API HTTP ${response.status}`,
        {
          status: response.status,
          code: (parsed && typeof parsed.code === 'string' && parsed.code)
            || (response.status === 403 ? 'forbidden' : response.status === 401 ? 'unauthorized' : 'http_error'),
          capability: parsed && typeof parsed.capability === 'string' ? parsed.capability : undefined,
          pluginId: parsed && typeof parsed.pluginId === 'string' ? parsed.pluginId : options.pluginId,
          body: parsed,
        },
      );
    }
    return parsed;
  }

  return Object.freeze({
    apiVersion: DESKTOP_API_VERSION,

    /**
     * Request interactive user confirmation for a model-invoked tool action.
     * Requires the `confirm` capability grant.
     * @param {{
     *   tool: string,
     *   action?: string,
     *   effect: 'read' | 'local' | 'external' | 'destructive' | 'code',
     *   summary?: string,
     *   details?: string,
     *   scope?: string,
     *   unattended?: boolean,
     * }} params
     */
    confirm(params) {
      return request('POST', '/desktop/confirm', params);
    },

    /**
     * Display a generated secret or pairing code in a native desktop dialog.
     * Requires the `show-secret` capability grant.
     * @param {{
     *   secret: string,
     *   tool?: string,
     *   title?: string,
     *   label?: string,
     *   hint?: string,
     * }} params
     */
    showSecret(params) {
      return request('POST', '/desktop/show-secret', params);
    },

    /**
     * Render an interactive HTML preview in the desktop panel.
     * Requires the `html-preview` capability grant.
     * @param {Record<string, unknown>} payload
     * @param {{ signal?: AbortSignal }} [reqOptions]
     */
    htmlPreview(payload, reqOptions) {
      return request('POST', '/desktop/html-preview', payload, reqOptions);
    },

    /**
     * Read non-secret Wisle Desktop runtime state.
     * Requires the `state-read` capability grant.
     */
    readState() {
      return request('GET', '/desktop/state');
    },

    /**
     * Query read-only active project/workspace metadata.
     * Requires the `project-read` capability grant.
     * @param {Record<string, unknown>} [query]
     */
    readProject(query = { action: 'list' }) {
      return request('POST', '/desktop/project', query);
    },
  });
}

module.exports = {
  DESKTOP_API_VERSION,
  CAPABILITIES,
  SUPPORTED_CAPABILITIES,
  DesktopSdkError,
  createDesktopClient,
};
