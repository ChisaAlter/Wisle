export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([250, 1_000, 3_000, 5_000, 10_000, 30_000]);

function safeDelay(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function retryDelays(value) {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_RETRY_DELAYS_MS];
  const valid = value.filter((delay) => Number.isFinite(delay) && delay >= 0);
  return valid.length > 0 ? valid : [...DEFAULT_RETRY_DELAYS_MS];
}

function totals(status) {
  const configured = Number.isInteger(status?.totals?.configured)
    ? status.totals.configured
    : (Array.isArray(status?.bots)
      ? status.bots.length
      : (Array.isArray(status?.accounts) ? status.accounts.length : 0));
  const connected = Number.isInteger(status?.totals?.connected)
    ? status.totals.connected
    : (Array.isArray(status?.bots)
      ? status.bots.filter((bot) => bot?.connected === true).length
      : (Array.isArray(status?.accounts)
        ? status.accounts.filter((account) => account?.connected === true).length
        : 0));
  return { configured, connected };
}

function isStatusSnapshot(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && (value.totals || Array.isArray(value.bots) || Array.isArray(value.accounts)),
  );
}

/**
 * Supervises IM channel bot connections against the in-process Harness HTTP API.
 * Remains dormant with zero scheduled timers when no bots are configured, and
 * wakes immediately when configuration changes or reconnect is requested.
 */
export class ChannelConnectionSupervisor {
  #controller;
  #harness;
  #logger;
  #logPrefix;
  #unitLabel;
  #retryDelays;
  #healthyIntervalMs;
  #setTimeout;
  #clearTimeout;
  #timer = null;
  #running = null;
  #retryIndex = 0;
  #closed = false;
  #started = false;
  #dormant = false;
  #woken = false;
  #wakeRequested = false;
  #ready;
  #resolveReady;

  constructor({
    channel,
    logPrefix,
    unitLabel = 'bots',
    errorPrefix = 'ConnectionSupervisor',
    controller,
    harness,
    logger = console,
    retryDelaysMs,
    healthyIntervalMs = 15_000,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = {}) {
    if (!controller || typeof controller.initialize !== 'function' || typeof controller.status !== 'function') {
      throw new TypeError(`${errorPrefix} requires a controller`);
    }
    if (!harness || typeof harness.ensureRunning !== 'function') {
      throw new TypeError(`${errorPrefix} requires a Harness client`);
    }
    this.#controller = controller;
    this.#harness = harness;
    this.#logger = logger;
    this.#logPrefix = logPrefix ?? (channel ? `[dsh-im:${channel}]` : '[dsh-im]');
    this.#unitLabel = unitLabel;
    this.#retryDelays = retryDelays(retryDelaysMs);
    this.#healthyIntervalMs = safeDelay(healthyIntervalMs, 15_000);
    this.#setTimeout = setTimeoutImpl;
    this.#clearTimeout = clearTimeoutImpl;
    this.#ready = new Promise((resolve) => {
      this.#resolveReady = resolve;
    });
  }

  get ready() {
    return this.#ready;
  }

  get dormant() {
    return this.#dormant;
  }

  start() {
    if (this.#started || this.#closed) return this;
    this.#started = true;
    this.#boot();
    return this;
  }

  wake() {
    if (this.#closed) return this;
    if (this.#running !== null) {
      this.#wakeRequested = true;
      this.#retryIndex = 0;
      return this;
    }
    if (this.#dormant) {
      this.#dormant = false;
      this.#woken = true;
      this.#retryIndex = 0;
      this.#schedule(0);
      return this;
    }
    if (this.#started && this.#timer === null) {
      this.#woken = true;
      this.#retryIndex = 0;
      this.#schedule(0);
    }
    return this;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#dormant = false;
    this.#wakeRequested = false;
    this.#clearPendingTimer();
    await this.#running?.catch(() => undefined);
    this.#resolveReady?.(null);
    this.#resolveReady = null;
  }

  #clearPendingTimer() {
    if (this.#timer !== null) {
      this.#clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #boot() {
    let statusResult;
    try {
      statusResult = this.#controller.status();
    } catch {
      this.#schedule(0);
      return;
    }
    const handleInitialStatus = (status) => {
      if (this.#closed) return;
      if (this.#woken || this.#timer !== null || this.#running !== null) return;
      const { configured } = totals(status);
      if (configured === 0) {
        this.#dormant = true;
        this.#retryIndex = 0;
        this.#resolveReady?.(status);
        this.#resolveReady = null;
        return;
      }
      this.#dormant = false;
      this.#schedule(0);
    };
    if (statusResult && typeof statusResult.then === 'function') {
      statusResult.then(handleInitialStatus, () => {
        if (!this.#closed && !this.#woken && this.#timer === null && this.#running === null) {
          this.#schedule(0);
        }
      });
    } else {
      handleInitialStatus(statusResult);
    }
  }

  #schedule(delayMs) {
    if (this.#closed) return;
    this.#clearPendingTimer();
    this.#timer = this.#setTimeout(() => {
      this.#timer = null;
      void this.#run();
    }, delayMs);
    this.#timer?.unref?.();
  }

  async #run() {
    if (this.#closed || this.#running) return;
    const operation = this.#reconcile();
    this.#running = operation;
    try {
      await operation;
    } finally {
      if (this.#running === operation) this.#running = null;
      if (this.#wakeRequested && !this.#closed) {
        this.#wakeRequested = false;
        this.#dormant = false;
        this.#retryIndex = 0;
        this.#schedule(0);
      }
    }
  }

  async #reconcile() {
    try {
      await this.#harness.ensureRunning();
      if (this.#closed) return;
      const initialized = await this.#controller.initialize();
      if (this.#closed) return;
      const status = isStatusSnapshot(initialized)
        ? initialized
        : await this.#controller.status();
      if (this.#closed) return;
      this.#resolveReady?.(status);
      this.#resolveReady = null;
      const { configured, connected } = totals(status);
      if (configured === 0) {
        this.#retryIndex = 0;
        this.#dormant = true;
        this.#clearPendingTimer();
        return;
      }
      this.#dormant = false;
      if (connected < configured) {
        const delay = this.#retryDelays[Math.min(this.#retryIndex, this.#retryDelays.length - 1)];
        this.#retryIndex += 1;
        this.#logger.warn?.(
          `${this.#logPrefix} ${connected}/${configured} ${this.#unitLabel} connected; retrying in ${delay}ms`,
        );
        this.#schedule(delay);
        return;
      }
      this.#retryIndex = 0;
      this.#schedule(this.#healthyIntervalMs);
    } catch (error) {
      if (this.#closed) return;
      const delay = this.#retryDelays[Math.min(this.#retryIndex, this.#retryDelays.length - 1)];
      this.#retryIndex += 1;
      this.#logger.warn?.(
        `${this.#logPrefix} connection reconciliation failed; retrying in ${delay}ms`,
        error,
      );
      this.#schedule(delay);
    }
  }
}

export class TokenConnectionSupervisor extends ChannelConnectionSupervisor {
  constructor(options = {}) {
    if (!options?.channel) {
      throw new TypeError('TokenConnectionSupervisor requires a channel');
    }
    super({
      ...options,
      errorPrefix: 'TokenConnectionSupervisor',
    });
  }
}

export function createTokenConnectionSupervisor(options) {
  return new TokenConnectionSupervisor(options);
}
